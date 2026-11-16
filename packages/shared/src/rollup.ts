/** A raw event row as returned by INSERT ... RETURNING (i.e. actually inserted, not a duplicate). */
export interface InsertedEvent {
  workspaceId: string;
  projectId: string;
  ts: Date;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  costMicro: bigint | null;
  status: string;
  userId: string | null;
  orgId: string | null;
  feature: string | null;
}

export const ROLLUP_DIMENSIONS = ["total", "user", "org", "feature", "model", "user_feature"] as const;
export type RollupDimension = (typeof ROLLUP_DIMENSIONS)[number];

/** Separator for composite dimension values. Unit Separator cannot appear in a tag by accident. */
export const DIM_SEP = "\u001f";

export interface RollupDelta {
  workspaceId: string;
  projectId: string;
  dimension: RollupDimension;
  /** "" means untagged (for user/org/feature) or the single total row. */
  dimensionValue: string;
  bucket: Date;
  costMicro: bigint;
  tokensIn: bigint;
  tokensOut: bigint;
  tokensCached: bigint;
  requests: bigint;
  errors: bigint;
  unpricedRequests: bigint;
}

export function hourBucket(ts: Date): Date {
  return new Date(Math.floor(ts.getTime() / 3_600_000) * 3_600_000);
}

export function dayBucket(ts: Date): Date {
  return new Date(Math.floor(ts.getTime() / 86_400_000) * 86_400_000);
}

export function dimensionValues(
  e: Pick<InsertedEvent, "provider" | "model" | "userId" | "orgId" | "feature">,
): [RollupDimension, string][] {
  const out: [RollupDimension, string][] = [
    ["total", ""],
    ["user", e.userId ?? ""],
    ["org", e.orgId ?? ""],
    ["feature", e.feature ?? ""],
    ["model", `${e.provider}/${e.model}`],
  ];
  if (e.userId) out.push(["user_feature", `${e.userId}${DIM_SEP}${e.feature ?? ""}`]);
  return out;
}

function aggregate(rows: readonly InsertedEvent[], bucketOf: (ts: Date) => Date): RollupDelta[] {
  const acc = new Map<string, RollupDelta>();
  for (const e of rows) {
    const bucket = bucketOf(e.ts);
    for (const [dimension, dimensionValue] of dimensionValues(e)) {
      const key = `${e.projectId}|${dimension}|${dimensionValue}|${bucket.getTime()}`;
      let d = acc.get(key);
      if (!d) {
        d = {
          workspaceId: e.workspaceId,
          projectId: e.projectId,
          dimension,
          dimensionValue,
          bucket,
          costMicro: 0n,
          tokensIn: 0n,
          tokensOut: 0n,
          tokensCached: 0n,
          requests: 0n,
          errors: 0n,
          unpricedRequests: 0n,
        };
        acc.set(key, d);
      }
      d.costMicro += e.costMicro ?? 0n;
      d.tokensIn += BigInt(e.tokensIn);
      d.tokensOut += BigInt(e.tokensOut);
      d.tokensCached += BigInt(e.tokensCached);
      d.requests += 1n;
      if (e.status === "error") d.errors += 1n;
      if (e.costMicro === null) d.unpricedRequests += 1n;
    }
  }
  // Deterministic key order: concurrent batches then take row locks in the same order and cannot deadlock.
  return [...acc.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, d]) => d);
}

/**
 * Fold inserted events into commutative rollup increments. Because every delta is an
 * addition, batches can be applied in any order and still converge on the same totals.
 */
export function aggregateRollups(rows: readonly InsertedEvent[]): { hourly: RollupDelta[]; daily: RollupDelta[] } {
  return { hourly: aggregate(rows, hourBucket), daily: aggregate(rows, dayBucket) };
}
