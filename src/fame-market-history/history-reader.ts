/** Compose immutable, dated market definitions without copying retained history. */
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { candidateRun } from "./candidate-run.ts";
import { HistoryError } from "./api.ts";
import {
  activeDataset,
  validateHistory,
  type HistorySegment,
} from "./dataset.ts";
import { digest, integer } from "./model.ts";
import { sampledReader } from "./sampled-reader.ts";
import {
  validateSources,
  type WindowSource,
  type ReadPublication,
} from "./dated-publication.ts";
import type { SampledBucket, SampledPageRef } from "./sampled-live.ts";
import { sampledPolicy, type Currency } from "./sampled-market.ts";

const completedHistories = new WeakMap<
  DynamoDBDocumentClient,
  Map<string, HistorySegment[]>
>();

export async function completedArchiveHistory(
  db: DynamoDBDocumentClient,
  table: string,
  scopeId: string,
) {
  const key = JSON.stringify([table, scopeId]);
  const cache =
    completedHistories.get(db) ?? new Map<string, HistorySegment[]>();
  const cached = cache.get(key);
  if (cached) return cached;
  const signal = AbortSignal.timeout(1500);
  const [archive, run] = await Promise.all([
    activeDataset(table, db, signal),
    candidateRun(db, table).completed(signal),
  ]);
  if (!run || archive.scope.id !== scopeId)
    throw new Error("Historical archive is incomplete or has the wrong scope");
  const boundary = integer(run.to, "historical archive cutoff", 300);
  const history = [
    ...archive.history,
    {
      from: archive.history.at(-1)?.to ?? 0,
      to: boundary,
      scopeId,
      policyRevision: sampledPolicy(archive.scope).revision,
    },
  ];
  validateHistory(history);
  // Completed chunks and their frozen cutoff cannot be changed by the runner.
  cache.set(key, history);
  completedHistories.set(db, cache);
  return history;
}

export function historyReader(
  db: DynamoDBDocumentClient,
  table: string,
  currentRevision: string,
  now = Date.now,
  history: HistorySegment[] = [],
  historyTable = table,
) {
  validateHistory(history);
  if (
    historyTable === table &&
    history.some((s) => s.policyRevision === currentRevision)
  )
    throw new Error("Current policy repeats historical membership");
  const current = sampledReader(db, table, currentRevision, now);
  if (!history.length)
    return {
      ...current,
      revision: currentRevision,
      revisionAt: (_t: number) => currentRevision,
      tableAt: (_t: number) => table,
    };
  const acrossTables = historyTable !== table;
  const revision = digest(
    JSON.stringify({
      currentRevision,
      history,
      ...(acrossTables ? { historyTable } : {}),
    }),
  );
  const segments = [
    ...history.map((segment) => ({ ...segment, table: historyTable })),
    {
      from: history.at(-1)!.to,
      to: Infinity,
      policyRevision: currentRevision,
      table,
    },
  ].map((segment) => ({
    ...segment,
    sourceId: acrossTables
      ? digest(JSON.stringify([segment.table, segment.policyRevision]))
      : segment.policyRevision,
  }));
  // All readers share the same deadline, including old snapshot and page reads.
  const started = now();
  const readers = new Map(
    segments.map((s) => [
      s.sourceId,
      sampledReader(db, s.table, s.policyRevision, () => now(), {
        emptyFrom: s.from,
        forceWindow: true,
      }),
    ]),
  );
  const budget = () => {
    if (now() - started >= 6500)
      throw new HistoryError(503, "history-read-budget-exceeded");
  };
  const segmentAt = (t: number) =>
    segments.find((s) => t >= s.from && t < s.to)!;
  const revisionAt = (t: number) => segmentAt(t).policyRevision;
  const tableAt = (t: number) => segmentAt(t).table;
  const window = async (
    from: number,
    to: number,
    sources?: WindowSource[],
  ): Promise<ReadPublication> => {
    if (
      ![from, to].every(
        (t) => Number.isSafeInteger(t) && t >= 0 && t % 300 === 0,
      ) ||
      to <= from ||
      to - from > 86400
    )
      throw new HistoryError(400, "invalid-query");
    const included = segments.filter((s) => from < s.to && to > s.from);
    if (included.length > 8)
      throw new HistoryError(503, "history-read-budget-exceeded");
    if (sources) {
      validateSources(sources);
      if (
        sources.some((s) => !included.some((i) => i.sourceId === s.revision)) ||
        included.some((i) => !sources.some((s) => s.revision === i.sourceId))
      )
        throw new HistoryError(400, "invalid-query");
    }
    const pages: SampledPageRef[] = [],
      selected: WindowSource[] = [];
    let nextTimestamp = from;
    for (const s of included) {
      budget();
      const lower = Math.max(from, s.from),
        upper = Math.min(to, s.to);
      const p = await readers.get(s.sourceId)!.window(
        lower,
        upper,
        sources
          ?.filter((v) => v.revision === s.sourceId)
          .map(({ revision: _, ...v }) => v),
      );
      if (!("sources" in p)) throw new Error("Unpinned history segment");
      pages.push(
        ...p.pages.filter((r) => r.timestamp >= lower && r.timestamp < upper),
      );
      selected.push(...p.sources.map((v) => ({ ...v, revision: s.sourceId })));
      nextTimestamp = Math.max(nextTimestamp, Math.min(upper, p.nextTimestamp));
    }
    const body = {
      version: "fame-history-window-v1" as const,
      policyRevision: revision,
      startTimestamp: from,
      nextTimestamp,
      pages,
    };
    return {
      ...body,
      sources: selected,
      generation: digest(
        JSON.stringify({ ...body, sources: selected, from, to }),
      ),
    };
  };
  const pages = async (refs: SampledPageRef[], currency: Currency) => {
    if (refs.length > 288) throw new Error("Too many history pages");
    const result = new Map<number, SampledBucket>();
    let bytes = 0;
    for (const s of segments) {
      const part = refs.filter((r) => segmentAt(r.timestamp) === s);
      if (!part.length) continue;
      budget();
      for (const [t, b] of await readers
        .get(s.sourceId)!
        .pages(part, currency)) {
        bytes += Buffer.byteLength(JSON.stringify(b));
        if (bytes > 2 * 1024 * 1024)
          throw new Error("Sampled response too large");
        result.set(t, b);
      }
    }
    return result;
  };
  const availability = async (before?: number) => {
    const first = await readers.get(segments[0].sourceId)!.availability();
    budget();
    const live = await current.get("published");
    const latest = live
      ? (await current.publication()).nextTimestamp - 300
      : history.at(-1)!.to - 300;
    return {
      ...first,
      policyRevision: revision,
      latestAvailableTimestamp: latest,
      ...(before === undefined
        ? {}
        : { before, hasEarlier: first.earliestAvailableTimestamp < before }),
    };
  };
  return {
    ...current,
    revision,
    revisionAt,
    tableAt,
    window,
    pages,
    availability,
  };
}
