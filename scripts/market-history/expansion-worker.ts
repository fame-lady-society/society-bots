import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { readActivity } from "../../src/fame-market-history/activity-api.ts";
import { readChart } from "../../src/fame-market-history/chart-api.ts";
import {
  expansionKey,
  getRow,
  validateExpansion,
  type ExpansionJob,
} from "../../src/fame-market-history/dataset-transition.ts";
import { completedArchiveHistory } from "../../src/fame-market-history/history-reader.ts";
import {
  activeScopeKey,
  progressKey,
  sampledKey,
} from "../../src/fame-market-history/keys.ts";
import { sampledPolicy } from "../../src/fame-market-history/sampled-market.ts";
import { cursorKey } from "../../src/fame-market-history/storage.ts";

const script = fileURLToPath(new URL("./expansion.mjs", import.meta.url));
const plan = fileURLToPath(
  new URL("./eight-pool-expansion.json", import.meta.url),
);

async function run(mode: "stage" | "activate") {
  const child = spawn(process.execPath, [script, mode, plan, "--apply"], {
    stdio: "inherit",
  });
  const [code] = await once(child, "close");
  if (code !== 0) throw new Error(`FAME scope expansion ${mode} failed`);
}

export async function handler(
  _event: unknown,
  context: { getRemainingTimeInMillis(): number },
) {
  await run("stage");
  const table = process.env.FAME_HISTORY_TABLE;
  const archiveTable = process.env.FAME_HISTORY_ARCHIVE_TABLE;
  if (!table || !archiveTable || table === archiveTable)
    throw new Error("Missing the two FAME history tables");
  // The scheduled pass is bounded. A busy pass can leave cutover to the next one.
  if (context.getRemainingTimeInMillis() < 120000) return;
  const job = JSON.parse(await readFile(plan, "utf8")) as ExpansionJob;
  const { source, target, jobId } = validateExpansion(job);
  const client = new DynamoDBClient({ maxAttempts: 2 });
  const db = DynamoDBDocumentClient.from(client);
  try {
    const active = await getRow(db, table, activeScopeKey);
    if (active?.scopeId === target.scope.id) {
      const key = expansionKey(target.scope.id);
      const receipt = await getRow(db, table, key);
      if (receipt?.chartVerifiedAt) return;
      const revision = sampledPolicy(target.scope).revision;
      const publication = await getRow(
        db,
        table,
        sampledKey(revision, "published"),
      );
      const liveTo = publication?.nextTimestamp;
      if (typeof liveTo !== "number")
        throw new Error("Missing active publication");
      const boundary = job.sampleStart + 300;
      for (const [from, to] of [
        [boundary - 300, boundary + 300],
        [liveTo - 600, liveTo],
      ]) {
        for (const currency of ["ETH", "USDC"]) {
          const query = new URLSearchParams({
            currency,
            from: String(from),
            to: String(to),
          });
          const response = await fetch(
            `https://www.fameladysociety.com/api/fame/history?${query}`,
            { signal: AbortSignal.timeout(12000) },
          );
          if (!response.ok)
            throw new Error("Public chart is unavailable after cutover");
          const chart = await response.json();
          if (
            chart.pools?.length !== target.scope.pools.length ||
            chart.upserts?.length !== 2 ||
            chart.upserts.some(
              (row: { publicationStatus?: string }) =>
                row.publicationStatus !== "published",
            )
          )
            throw new Error(
              "Public chart has not verified the eight-pool cutover",
            );
        }
      }
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: key,
          UpdateExpression: "SET chartVerifiedAt = :time",
          ConditionExpression: "jobId = :id AND #status = :active",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":id": jobId,
            ":active": "active",
            ":time": Date.now(),
          },
        }),
      );
      console.log(
        JSON.stringify({
          event: "eight-pool-chart-verified",
          jobId,
          boundary,
          liveTo,
        }),
      );
      return;
    }
    if (active?.scopeId !== source.scope.id)
      throw new Error("Unexpected active scope for the expansion");

    const revision = sampledPolicy(target.scope).revision;
    const [oldRaw, newRaw, aggregated, oldPublication, publication] =
      await Promise.all([
        getRow(db, table, cursorKey(source.scope.id)),
        getRow(db, table, cursorKey(target.scope.id)),
        getRow(db, table, progressKey(target.scope.id)),
        getRow(
          db,
          table,
          sampledKey(sampledPolicy(source.scope).revision, "published"),
        ),
        getRow(db, table, sampledKey(revision, "published")),
      ]);
    const newestClosed = Math.floor(Date.now() / 300000) * 300;
    if (
      typeof newRaw?.nextBlock !== "number" ||
      newRaw.nextBlock !== oldRaw?.nextBlock ||
      newRaw.previousHash !== oldRaw?.previousHash ||
      aggregated?.nextBlock !== newRaw.nextBlock ||
      publication?.pages?.length !== 288 ||
      typeof publication.nextTimestamp !== "number" ||
      typeof oldPublication?.nextTimestamp !== "number" ||
      publication.nextTimestamp < oldPublication.nextTimestamp ||
      publication.nextTimestamp < newestClosed - 900
    ) {
      return;
    }

    const history = await completedArchiveHistory(
      db,
      archiveTable,
      target.scope.id,
    );
    const boundary = history.at(-1)!.to;
    if (boundary !== job.sampleStart + 300)
      throw new Error(
        "Historical dataset cutoff differs from the staging plan",
      );
    const opening = sampledKey(revision, `observation:${job.sampleStart}`);
    const [historicalOpening, stagedOpening] = await Promise.all([
      getRow(db, archiveTable, opening),
      getRow(db, table, opening),
    ]);
    if (
      !historicalOpening?.sha256 ||
      historicalOpening.sha256 !== stagedOpening?.sha256
    )
      throw new Error(
        "Rebuilt price observation disagrees with historical opening",
      );

    const span = { from: boundary - 300, to: boundary + 300 };
    for (const currency of ["ETH", "USDC"] as const) {
      const [chart, activity] = await Promise.all([
        readChart(
          db,
          table,
          target.scope,
          { ...span, currency, series: "market" },
          Date.now,
          undefined,
          history,
          archiveTable,
        ),
        readActivity(
          db,
          table,
          target.scope,
          { ...span, currency, type: "all", limit: 50 },
          Date.now,
          history,
          archiveTable,
        ),
      ]);
      if (
        chart.pools.length !== target.scope.pools.length ||
        chart.upserts.length !== 2 ||
        chart.upserts.some(
          (row, index) =>
            row.timestamp !== span.from + index * 300 ||
            row.publicationStatus !== "published",
        ) ||
        activity.coverage.unavailableBuckets.length
      )
        throw new Error(
          "Cross-table chart or activity is incomplete at the join",
        );
    }
    console.log(
      JSON.stringify({ event: "eight-pool-join-verified", jobId, boundary }),
    );
    // This command independently verifies the recent full day, then compares and
    // swaps both scopes' durable checkpoints in one DynamoDB transaction.
    await run("activate");
  } finally {
    client.destroy();
  }
}
