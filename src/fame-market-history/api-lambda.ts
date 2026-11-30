import additions from "./isolated-pools.json" with { type: "json" };
import { parseFamePoolStateRegistry } from "../fame-swap-pool-state/registry/index.ts";
import { activeDataset } from "./dataset.ts";
import { fullScope } from "./full-scope.ts";
import { parseAvailabilityRequest } from "./availability-api.ts";
import { parseActivityRequest, readActivity } from "./activity-api.ts";
import { digest } from "./model.ts";
import { sampledPolicy } from "./sampled-market.ts";
import {
  completedArchiveHistory,
  historyReader as datedReader,
} from "./history-reader.ts";
import { gzipSync } from "node:zlib";
import { parseChartRequest, readChart } from "./chart-api.ts";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { HistoryError, historyReader, parseHistoryRequest } from "./api.ts";
import { fameHistoryRegistry } from "./registry.ts";
import { historyScope } from "./model.ts";
import { servingRevision } from "./revision.ts";

import { parseSampledRequest, readSampledMarket } from "./sampled-api.ts";

// Syntax validation recognizes reviewed IDs; the active dataset below still authorizes membership.
const availableScope = historyScope(
  parseFamePoolStateRegistry({
    ...fameHistoryRegistry,
    pools: [...fameHistoryRegistry.pools, ...additions],
  }),
);
const db = DynamoDBDocumentClient.from(
  new DynamoDBClient({
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 1000, requestTimeout: 1500 },
  }),
);
const archiveScopeId = fullScope().id;

async function readerHistory(
  live: Awaited<ReturnType<typeof activeDataset>>,
  liveTable: string,
) {
  const archiveTable = process.env.FAME_HISTORY_ARCHIVE_TABLE;
  if (!archiveTable || live.scope.id !== archiveScopeId)
    return { history: live.history, historyTable: liveTable };
  if (archiveTable === liveTable || live.history.length)
    throw new Error("Invalid historical archive configuration");
  return {
    history: await completedArchiveHistory(db, archiveTable, live.scope.id),
    historyTable: archiveTable,
  };
}

export async function handler(event: APIGatewayProxyEventV2) {
  const headers = {
    "content-type": "application/json",
    "cache-control": "private, no-store",
  };
  try {
    if (event.requestContext.http.method !== "GET" || event.body)
      throw new HistoryError(400, "invalid-request");
    // Validate availability before storage, then resolve the same active dataset
    // as chart/activity reads; deployed pool admission never selects it implicitly.
    if (
      new URLSearchParams(event.rawQueryString).get("view") === "availability"
    ) {
      const before = parseAvailabilityRequest(event.rawQueryString);
      const table = process.env.FAME_HISTORY_TABLE;
      if (!table) throw new Error("Missing history table");
      const selected = await activeDataset(
        table,
        db,
        AbortSignal.timeout(1500),
      );
      const { history, historyTable } = await readerHistory(selected, table);
      const body = await datedReader(
        db,
        table,
        sampledPolicy(selected.scope).revision,
        Date.now,
        history,
        historyTable,
      ).availability(before);
      return { statusCode: 200, headers, body: JSON.stringify(body) };
    }
    let scope = availableScope;

    const activity =
      new URLSearchParams(event.rawQueryString).get("view") === "activity";
    const activityRequest = activity
      ? parseActivityRequest(event.rawQueryString, scope)
      : null;
    const chart =
      new URLSearchParams(event.rawQueryString).get("view") === "chart";
    const chartRequest = chart
      ? parseChartRequest(event.rawQueryString, scope)
      : null;
    const sampled =
      new URLSearchParams(event.rawQueryString).get("view") ===
      "sampled-market";
    const sampledRequest = sampled
      ? parseSampledRequest(event.rawQueryString)
      : null;
    const request =
      sampled || chart || activity
        ? null
        : parseHistoryRequest(event.rawQueryString, scope);
    const table = process.env.FAME_HISTORY_TABLE;
    if (!table) throw new Error("Missing history table");
    // Leave room for the existing 6.5s page-read budget inside the 10s Lambda.
    const selected = await activeDataset(table, db, AbortSignal.timeout(1500));
    const { history, historyTable } =
      chart || activity || sampled
        ? await readerHistory(selected, table)
        : { history: selected.history, historyTable: table };
    scope = selected.scope;
    const metadata = selected.metadata;
    const metadataRevision = servingRevision(scope, metadata);
    if (activity) parseActivityRequest(event.rawQueryString, scope);
    else if (chart) parseChartRequest(event.rawQueryString, scope);
    else if (!sampled) parseHistoryRequest(event.rawQueryString, scope);
    const publication = chart
      ? await datedReader(
          db,
          table,
          sampledPolicy(scope).revision,
          Date.now,
          history,
          historyTable,
        ).window(chartRequest!.from, chartRequest!.to)
      : undefined;
    const etag =
      chart && !chartRequest!.cursor
        ? `W/"${digest(JSON.stringify([publication!.generation, chartRequest!.currency, chartRequest!.series, chartRequest!.from, chartRequest!.to]))}"`
        : undefined;
    const chartHeaders = {
      ...headers,
      ...(etag ? { etag } : {}),
      vary: "Accept-Encoding",
    };
    if (
      etag &&
      event.headers?.["if-none-match"]
        ?.split(",")
        .map((v) => v.trim())
        .includes(etag)
    )
      return { statusCode: 304, headers: chartHeaders, body: "" };
    const body = activity
      ? await readActivity(
          db,
          table,
          scope,
          activityRequest!,
          Date.now,
          history,
          historyTable,
        )
      : chart
        ? await readChart(
            db,
            table,
            scope,
            chartRequest!,
            Date.now,
            publication,
            history,
            historyTable,
          )
        : sampled
          ? await readSampledMarket(
              db,
              table,
              scope,
              sampledRequest!,
              Date.now,
              history,
              historyTable,
            )
          : await historyReader({
              db,
              table,
              scope,
              metadata,
              metadataRevision,
            })(request!);
    const json = JSON.stringify(body);
    // API Gateway HTTP API decodes this binary envelope for the client.
    const gzip = (event.headers?.["accept-encoding"] ?? "")
      .split(",")
      .some((part) => {
        const [coding, ...params] = part.trim().split(";");
        const q = params.find((p) => p.trim().startsWith("q="));
        return coding === "gzip" && (!q || Number(q.trim().slice(2)) > 0);
      });
    if ((chart || activity) && gzip)
      return {
        statusCode: 200,
        headers: { ...chartHeaders, "content-encoding": "gzip" },
        body: gzipSync(json).toString("base64"),
        isBase64Encoded: true,
      };
    return {
      statusCode: 200,
      headers: chart || activity ? chartHeaders : headers,
      body: json,
    };
  } catch (error) {
    const known = error instanceof HistoryError;
    const code = known ? error.code : "history-unavailable";
    if (!known || error.status >= 500)
      console.error(JSON.stringify({ event: "history-read-failed", code }));
    return {
      statusCode: known ? error.status : 503,
      headers,
      body: JSON.stringify({ error: code }),
    };
  }
}
