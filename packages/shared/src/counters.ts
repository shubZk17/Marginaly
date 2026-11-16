import {
  crossedThresholds, effectiveLimit, isBlocked, isHot, subjectFor, subjectFromField,
  type Budget, type EventTags, type Override, type PlanOf, type Subject,
} from "./budgets";
import { sha256Hex } from "./crypto";
import type { ProjectConfig } from "./project-config";
import { CAS_SET_LUA, keys, RESERVE_LUA, SETTLE_LUA, type Redis } from "./redis";
import { windowEnd, windowKey, windowTtlSeconds } from "./windows";

/** A budget threshold (50/80/100%) that a subject just crossed. */
export interface Crossing {
  budget: Budget;
  subject: Subject;
  pct: number;
  spentMicro: bigint;
  limitMicro: bigint;
  /** Effective action after overrides. */
  action: "soft" | "hard";
  window: string;
  resetAt: Date;
}

export interface SpendEvent {
  tags: EventTags;
  costMicro: bigint;
  ts: Date;
}

function crossingsFor(
  budget: Budget, subject: Subject, before: bigint, after: bigint, overrides: readonly Override[], at: Date, now: Date,
): { crossings: Crossing[]; hot: boolean } {
  const eff = effectiveLimit(budget, subject, overrides, now);
  if (eff.exempt) return { crossings: [], hot: isHot(after, eff.limitMicro) };
  const crossings = crossedThresholds(before, after, eff.limitMicro).map((pct) => ({
    budget, subject, pct, spentMicro: after, limitMicro: eff.limitMicro, action: eff.action,
    window: windowKey(budget.window, at), resetAt: windowEnd(budget.window, at),
  }));
  return { crossings, hot: isHot(after, eff.limitMicro) };
}

/**
 * Add committed spend to the Redis budget counters and report threshold crossings.
 * Increments are plain HINCRBYs: commutative, so batches may arrive in any order.
 * Counters are a performance layer over Postgres rollups; reconciliation repairs any drift.
 */
export async function applySpend(
  redis: Redis, config: ProjectConfig, events: readonly SpendEvent[], planOf: PlanOf, now: Date = new Date(),
): Promise<Crossing[]> {
  if (!config.budgets.length || !events.length) return [];
  interface Inc { budget: Budget; subject: Subject; at: Date; amount: bigint }
  const incs = new Map<string, Inc>();
  for (const e of events) {
    if (e.costMicro <= 0n) continue;
    for (const budget of config.budgets) {
      const subject = subjectFor(budget, e.tags, planOf);
      if (!subject) continue;
      const k = `${budget.id}|${windowKey(budget.window, e.ts)}|${subject.field}`;
      const inc = incs.get(k);
      if (inc) inc.amount += e.costMicro;
      else incs.set(k, { budget, subject, at: e.ts, amount: e.costMicro });
    }
  }
  if (!incs.size) return [];
  const list = [...incs.values()];
  const pipe = redis.pipeline();
  for (const i of list) {
    const key = keys.counter(i.budget.id, i.budget.window, i.at);
    pipe.hincrby(key, i.subject.field, i.amount.toString());
    pipe.expire(key, windowTtlSeconds(i.budget.window, i.at));
  }
  const res = await pipe.exec();
  if (!res) throw new Error("redis pipeline aborted");
  const crossings: Crossing[] = [];
  const hotPipe = redis.pipeline();
  let hotCount = 0;
  list.forEach((i, idx) => {
    const [err, value] = res[idx * 2]!;
    if (err) throw err;
    const after = BigInt(value as number | string);
    const r = crossingsFor(i.budget, i.subject, after - i.amount, after, config.overrides, i.at, now);
    crossings.push(...r.crossings);
    if (r.hot) {
      const hk = keys.hot(i.budget.id, i.budget.window, i.at);
      hotPipe.sadd(hk, i.subject.field);
      hotPipe.expire(hk, windowTtlSeconds(i.budget.window, i.at));
      hotCount++;
    }
  });
  if (hotCount) await hotPipe.exec();
  return crossings;
}

// ------------------------------------------------------------------ gateway: reserve then settle

export interface Reservation {
  requestId: string;
  amountMicro: bigint;
  at: Date;
  /** Hard budgets this request holds a reservation against. */
  holds: { budget: Budget; subject: Subject; limitMicro: bigint }[];
}

export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; reason: "budget_exceeded"; budget: Budget; subject: Subject; resetAt: Date; spentMicro: bigint; limitMicro: bigint }
  | { ok: false; reason: "blocked"; override: Override };

const RESERVATION_TTL_MS = 10 * 60_000;

/** Hard budgets (after overrides) that apply to a request with these tags. */
export function applicableHardBudgets(config: ProjectConfig, tags: EventTags, planOf: PlanOf, now: Date) {
  const out: { budget: Budget; subject: Subject; limitMicro: bigint }[] = [];
  for (const budget of config.budgets) {
    const subject = subjectFor(budget, tags, planOf);
    if (!subject) continue;
    const eff = effectiveLimit(budget, subject, config.overrides, now);
    if (eff.exempt || eff.action !== "hard") continue;
    out.push({ budget, subject, limitMicro: eff.limitMicro });
  }
  return out;
}

function holdKeys(h: Reservation["holds"][number], at: Date): [string, string] {
  return [keys.counter(h.budget.id, h.budget.window, at), keys.reservations(h.budget.id, h.budget.window, at, h.subject.field)];
}

/**
 * Atomically reserve the worst-case cost of a request against every applicable hard budget.
 * Either all budgets have room (spent + outstanding reservations + amount <= limit) and the
 * reservation is recorded, or nothing is recorded and the exhausted budget is returned.
 */
export async function reserve(
  redis: Redis, config: ProjectConfig, tags: EventTags, planOf: PlanOf, amountMicro: bigint, requestId: string,
  now: Date = new Date(),
): Promise<ReserveResult> {
  const blocked = isBlocked(tags, config.overrides, now);
  if (blocked) return { ok: false, reason: "blocked", override: blocked };
  const holds = applicableHardBudgets(config, tags, planOf, now);
  const reservation: Reservation = { requestId, amountMicro, at: now, holds };
  if (!holds.length) return { ok: true, reservation };
  const k: string[] = [];
  const argv: string[] = [now.getTime().toString(), (now.getTime() + RESERVATION_TTL_MS).toString(), requestId, amountMicro.toString(), holds.length.toString()];
  for (const h of holds) {
    k.push(...holdKeys(h, now));
    argv.push(h.subject.field, h.limitMicro.toString());
  }
  const reply = (await redis.eval(RESERVE_LUA, k.length, ...k, ...argv)) as [number, number?, string?, string?];
  if (reply[0] === 1) return { ok: true, reservation };
  const failed = holds[(reply[1] ?? 1) - 1]!;
  return {
    ok: false, reason: "budget_exceeded", budget: failed.budget, subject: failed.subject,
    resetAt: windowEnd(failed.budget.window, now), spentMicro: BigInt(reply[2] ?? "0") + BigInt(reply[3] ?? "0"),
    limitMicro: failed.limitMicro,
  };
}

/** How long a settled cost stays held as a reservation while its usage event travels the pipeline. */
export const SETTLE_HOLD_MS = 60_000;

/**
 * Replace the worst-case reservation with the real cost (0 releases it outright, e.g. when
 * the upstream call failed). The spent counter itself is updated by the event pipeline.
 */
export async function settle(redis: Redis, reservation: Reservation, actualMicro: bigint, now: Date = new Date()): Promise<void> {
  const { holds, at } = reservation;
  if (!holds.length) return;
  const k = holds.map((h) => holdKeys(h, at)[1]);
  await redis.eval(
    SETTLE_LUA, k.length, ...k,
    reservation.requestId, reservation.amountMicro.toString(), actualMicro.toString(), (now.getTime() + SETTLE_HOLD_MS).toString(),
  );
}

// ------------------------------------------------------------------ budget-state snapshot (SDK)

export interface BudgetStateSnapshot {
  v: 1;
  /** Hard budgets in force. `value: null` means "each" (per user / org / feature). */
  budgets: {
    id: string; name: string; scope: Budget["scope"]; value: string | null; window: Budget["window"];
    limit_micro: string; fail_mode: Budget["failMode"]; reset_at: string;
  }[];
  /** Subjects at >= 50% of their limit, with limits already adjusted for overrides. */
  usage: { budget_id: string; dimension: Subject["dimension"]; value: string; spent_micro: string; limit_micro: string; enforce: boolean }[];
  /** Tags blocked outright (manual block or runaway-loop auto-block). */
  blocks: { dimension: Override["dimension"]; value: string; until: string | null }[];
  /** provider/model -> [input, output, cached] micro-USD per 1M tokens, so the SDK can price local spend. */
  prices: Record<string, [string, string, string]>;
}

const MAX_HOT_SUBJECTS = 5_000;

export async function buildBudgetState(
  redis: Redis, config: ProjectConfig, prices: BudgetStateSnapshot["prices"], now: Date = new Date(),
): Promise<{ body: string; etag: string }> {
  const snapshot: BudgetStateSnapshot = { v: 1, budgets: [], usage: [], blocks: [], prices };
  for (const budget of config.budgets) {
    if (budget.action !== "hard") continue;
    snapshot.budgets.push({
      id: budget.id, name: budget.name, scope: budget.scope, value: budget.scopeValue, window: budget.window,
      limit_micro: budget.thresholdMicro.toString(), fail_mode: budget.failMode,
      reset_at: windowEnd(budget.window, now).toISOString(),
    });
    const fields = (await redis.srandmember(keys.hot(budget.id, budget.window, now), MAX_HOT_SUBJECTS)).sort();
    if (!fields.length) continue;
    const spent = await redis.hmget(keys.counter(budget.id, budget.window, now), ...fields);
    fields.forEach((field, i) => {
      const subject = subjectFromField(budget, field);
      const eff = effectiveLimit(budget, subject, config.overrides, now);
      snapshot.usage.push({
        budget_id: budget.id, dimension: subject.dimension, value: subject.value, spent_micro: spent[i] ?? "0",
        limit_micro: eff.limitMicro.toString(), enforce: !eff.exempt && eff.action === "hard",
      });
    });
  }
  for (const o of config.overrides) {
    if (o.kind !== "block" || (o.expiresAt && o.expiresAt <= now)) continue;
    snapshot.blocks.push({ dimension: o.dimension, value: o.value, until: o.expiresAt?.toISOString() ?? null });
  }
  const body = JSON.stringify(snapshot);
  return { body, etag: `"${sha256Hex(body).slice(0, 32)}"` };
}

// ------------------------------------------------------------------ reconciliation primitive

/** See CAS_SET_LUA: returns true when the counter was corrected. */
export async function casSetCounter(
  redis: Redis, key: string, field: string, expected: string | null, value: bigint, ttlSeconds: number,
): Promise<boolean> {
  const r = await redis.eval(CAS_SET_LUA, 1, key, field, expected ?? "", value.toString(), ttlSeconds.toString());
  return r === 1;
}
