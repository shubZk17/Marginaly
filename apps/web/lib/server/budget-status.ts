import { effectiveLimit, subjectFor, subjectFromField, windowEnd, type Budget, type Override } from "@marginly/shared";
import { rows, sql, type Tx } from "@marginly/shared/db/client";
import { keys } from "@marginly/shared/redis";
import { redis } from "./db";

export interface BudgetRow extends Budget {
  enabled: boolean;
  createdAt: Date;
  planName: string | null;
}

export interface OverrideRow extends Override {
  reason: string | null;
  createdBy: string;
  createdAt: Date;
}

export async function listBudgets(tx: Tx, projectId: string): Promise<BudgetRow[]> {
  const res = await rows<{
    id: string; name: string; scope: Budget["scope"]; scope_value: string | null; window: Budget["window"]; threshold_micro: bigint;
    action: Budget["action"]; fail_mode: Budget["failMode"]; enabled: boolean; created_at: Date; plan_name: string | null;
  }>(
    tx,
    sql`select b.id, b.name, b.scope, b.scope_value, b."window", b.threshold_micro, b.action, b.fail_mode, b.enabled, b.created_at,
               p.name as plan_name
          from budgets b left join plans p on b.scope = 'plan' and p.id::text = b.scope_value
         where b.project_id = ${projectId} order by b.created_at`,
  );
  return res.map((b) => ({
    id: b.id, projectId, name: b.name, scope: b.scope, scopeValue: b.scope_value, window: b.window, thresholdMicro: b.threshold_micro,
    action: b.action, failMode: b.fail_mode, enabled: b.enabled, createdAt: b.created_at, planName: b.plan_name,
  }));
}

export async function listOverrides(tx: Tx, projectId: string): Promise<OverrideRow[]> {
  const res = await rows<{
    id: string; dimension: Override["dimension"]; value: string; kind: Override["kind"]; budget_id: string | null; raise_micro: bigint | null;
    expires_at: Date | null; reason: string | null; created_by: string; created_at: Date;
  }>(
    tx,
    sql`select id, dimension, value, kind, budget_id, raise_micro, expires_at, reason, created_by, created_at from budget_overrides
         where project_id = ${projectId} and (expires_at is null or expires_at > now()) order by created_at desc`,
  );
  return res.map((o) => ({
    id: o.id, dimension: o.dimension, value: o.value, kind: o.kind, budgetId: o.budget_id, raiseMicro: o.raise_micro, expiresAt: o.expires_at,
    reason: o.reason, createdBy: o.created_by, createdAt: o.created_at,
  }));
}

export interface BudgetLive {
  /** Subjects at or above 50% of their limit, highest first (from the Redis hot set). */
  hot: { label: string; spent: bigint; limit: bigint; exempt: boolean }[];
  exceeded: number;
  near: number;
  resetAt: Date;
  /** False when Redis could not be read; the page then shows limits without live usage. */
  available: boolean;
}

/** Live state of one budget from the Redis counters. Never throws: Redis is a best-effort layer. */
export async function budgetLive(budget: Budget, overrides: readonly Override[], now: Date = new Date()): Promise<BudgetLive> {
  const out: BudgetLive = { hot: [], exceeded: 0, near: 0, resetAt: windowEnd(budget.window, now), available: true };
  try {
    const fields = await redis().srandmember(keys.hot(budget.id, budget.window, now), 500);
    if (!fields.length) return out;
    const spent = await redis().hmget(keys.counter(budget.id, budget.window, now), ...fields);
    fields.forEach((field, i) => {
      const subject = subjectFromField(budget, field);
      const eff = effectiveLimit(budget, subject, overrides, now);
      const value = BigInt(spent[i] ?? "0");
      out.hot.push({ label: subject.dimension === "project" ? "whole project" : subject.value, spent: value, limit: eff.limitMicro, exempt: eff.exempt });
      if (!eff.exempt && value >= eff.limitMicro) out.exceeded++;
      else if (!eff.exempt && value * 100n >= eff.limitMicro * 80n) out.near++;
    });
    out.hot.sort((a, b) => (b.spent > a.spent ? 1 : b.spent < a.spent ? -1 : 0));
  } catch {
    out.available = false;
  }
  return out;
}

export interface SubjectBudget {
  budget: BudgetRow;
  spent: bigint;
  limit: bigint;
  exempt: boolean;
  action: "soft" | "hard";
  resetAt: Date;
}

/** Budgets that apply to one user, with that user's current spend against each. */
export async function budgetsForUser(tx: Tx, projectId: string, userId: string, budgets: BudgetRow[], overrides: readonly Override[], now: Date = new Date()): Promise<SubjectBudget[]> {
  const [plan] = await rows<{ plan_id: string }>(tx, sql`select plan_id from entity_plans where project_id = ${projectId} and kind = 'user' and external_id = ${userId}`);
  const out: SubjectBudget[] = [];
  for (const budget of budgets) {
    if (!budget.enabled || budget.scope === "project" || budget.scope === "feature" || budget.scope === "org") continue;
    const subject = subjectFor(budget, { userId, orgId: null, feature: null }, (kind) => (kind === "user" ? plan?.plan_id : undefined));
    if (!subject) continue;
    const eff = effectiveLimit(budget, subject, overrides, now);
    let spent = 0n;
    try {
      spent = BigInt((await redis().hget(keys.counter(budget.id, budget.window, now), subject.field)) ?? "0");
    } catch {
      // Redis unavailable: show the limit with zero known spend rather than failing the page.
    }
    out.push({ budget, spent, limit: eff.limitMicro, exempt: eff.exempt, action: eff.action, resetAt: windowEnd(budget.window, now) });
  }
  return out;
}
