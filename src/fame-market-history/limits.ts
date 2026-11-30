import type { Header } from "./model.ts";

export const MAX_PUBLISHED_CANDLES = 90;
export const rangeSecondsForPools = (poolCount: number) =>
  (Math.floor(MAX_PUBLISHED_CANDLES / (poolCount + 1)) - 2) * 300;

export async function limitRangeEnd(
  header: (block: number) => Promise<Header>,
  previous: Header,
  upper: number,
  maxSeconds: number,
) {
  const cutoff = previous.timestamp + maxSeconds;
  if ((await header(upper)).timestamp <= cutoff) return upper;
  let lower = previous.number;
  while (upper - lower > 1) {
    const mid = Math.floor((lower + upper) / 2);
    if ((await header(mid)).timestamp <= cutoff) lower = mid;
    else upper = mid;
  }
  if (lower === previous.number)
    throw new Error("Collection range exceeds candle publication capacity");
  return lower;
}

export class WorkLimit extends Error {}
export class RangeLimit extends Error {}

export function isCapacityError(error: unknown): boolean {
  if (error instanceof WorkLimit || error instanceof RangeLimit) return true;
  return (
    error instanceof Error &&
    error.cause !== error &&
    error.cause !== undefined &&
    isCapacityError(error.cause)
  );
}
