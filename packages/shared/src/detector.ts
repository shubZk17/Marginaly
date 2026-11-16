import type { LoopDetectorConfig } from "./schemas";

export interface MinuteBucket {
  costMicro: bigint;
  requests: number;
}

export interface LoopVerdict {
  triggered: boolean;
  reason: "cost" | "requests" | null;
  /** How many times the baseline this minute is (null when the baseline is zero). */
  ratio: number | null;
}

const MINUTES_IN_7_DAYS = 7 * 24 * 60;

/** Per-minute baseline from a trailing 7-day total (taken from hourly rollups). */
export function baselinePerMinute(total7d: MinuteBucket): { costMicro: bigint; requests: number } {
  return {
    costMicro: total7d.costMicro / BigInt(MINUTES_IN_7_DAYS),
    requests: total7d.requests / MINUTES_IN_7_DAYS,
  };
}

/**
 * Runaway-loop rule: trigger when this minute's spend OR request rate exceeds
 * `multiplier` x the trailing 7-day per-minute baseline AND the absolute floor.
 * The floor stops quiet tags (baseline near zero) from tripping on normal use.
 */
export function evaluateLoop(current: MinuteBucket, total7d: MinuteBucket, cfg: LoopDetectorConfig): LoopVerdict {
  if (!cfg.enabled) return { triggered: false, reason: null, ratio: null };
  const base = baselinePerMinute(total7d);
  const floorCost = BigInt(cfg.floorCostMicro);
  // Integer-safe multiplier: compare cost * 100 > baseline * round(multiplier * 100).
  const mult100 = BigInt(Math.round(cfg.multiplier * 100));
  if (current.costMicro > floorCost && current.costMicro * 100n > base.costMicro * mult100) {
    const ratio = base.costMicro > 0n ? Number((current.costMicro * 100n) / base.costMicro) / 100 : null;
    return { triggered: true, reason: "cost", ratio };
  }
  if (current.requests > cfg.floorRequests && current.requests > base.requests * cfg.multiplier) {
    return { triggered: true, reason: "requests", ratio: base.requests > 0 ? current.requests / base.requests : null };
  }
  return { triggered: false, reason: null, ratio: null };
}
