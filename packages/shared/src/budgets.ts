import type { BudgetAction, BudgetScope, BudgetWindow, FailMode, OverrideKind } from "./schemas";

export interface Budget {
  id: string;
  projectId: string;
  name: string;
  scope: BudgetScope;
  /** Specific target, or null for "each" (per-user, per-org, per-feature). For plan scope: the plan id. */
  scopeValue: string | null;
  window: BudgetWindow;
  thresholdMicro: bigint;
  action: BudgetAction;
  failMode: FailMode;
}

export interface Override {
  id: string;
  dimension: "user" | "org" | "feature";
  value: string;
  kind: OverrideKind;
  budgetId: string | null;
  raiseMicro: bigint | null;
  expiresAt: Date | null;
}

export interface EventTags {
  userId: string | null;
  orgId: string | null;
  feature: string | null;
}

export type Dimension = "user" | "org" | "feature" | "project";

/** Which counter an event feeds for a budget. */
export interface Subject {
  /** Redis hash field. Plan subjects are prefixed so users and orgs cannot collide. */
  field: string;
  dimension: Dimension;
  value: string;
}

/** Resolves an entity's plan id; needed only for plan-scoped budgets. */
export type PlanOf = (kind: "user" | "org", externalId: string) => string | undefined;

export const PROJECT_FIELD = "_";

/**
 * The subject of `budget` that an event with these tags counts toward, or null when the
 * budget does not apply (untagged event, different target, entity not on the plan).
 */
export function subjectFor(budget: Budget, tags: EventTags, planOf: PlanOf): Subject | null {
  switch (budget.scope) {
    case "project":
      return { field: PROJECT_FIELD, dimension: "project", value: "" };
    case "user":
    case "org":
    case "feature": {
      const v = budget.scope === "user" ? tags.userId : budget.scope === "org" ? tags.orgId : tags.feature;
      if (!v) return null;
      if (budget.scopeValue !== null && budget.scopeValue !== v) return null;
      return { field: v, dimension: budget.scope, value: v };
    }
    case "plan": {
      if (!budget.scopeValue) return null;
      if (tags.userId && planOf("user", tags.userId) === budget.scopeValue)
        return { field: `u:${tags.userId}`, dimension: "user", value: tags.userId };
      if (tags.orgId && planOf("org", tags.orgId) === budget.scopeValue)
        return { field: `o:${tags.orgId}`, dimension: "org", value: tags.orgId };
      return null;
    }
  }
}

/** Reverse of `subjectFor` for a stored hash field. */
export function subjectFromField(budget: Pick<Budget, "scope">, field: string): Subject {
  if (budget.scope === "project") return { field, dimension: "project", value: "" };
  if (budget.scope === "plan") {
    return field.startsWith("o:")
      ? { field, dimension: "org", value: field.slice(2) }
      : { field, dimension: "user", value: field.slice(2) };
  }
  return { field, dimension: budget.scope, value: field };
}

export interface EffectiveLimit {
  limitMicro: bigint;
  /** Allowlisted: the budget neither alerts nor blocks for this subject. */
  exempt: boolean;
  /** Effective action after overrides (VIP downgrades hard to soft). */
  action: BudgetAction;
}

/**
 * Apply per-entity overrides to a budget:
 *  - allowlist: exempt from the budget entirely
 *  - vip: hard caps become soft (alerts still fire, calls are never blocked)
 *  - raise: limit temporarily raised to `raiseMicro` until expiry
 * Expired overrides are ignored. A `block` override is not a limit change; see `isBlocked`.
 */
export function effectiveLimit(
  budget: Pick<Budget, "id" | "thresholdMicro" | "action">,
  subject: Pick<Subject, "dimension" | "value">,
  overrides: readonly Override[],
  now: Date,
): EffectiveLimit {
  const out: EffectiveLimit = { limitMicro: budget.thresholdMicro, exempt: false, action: budget.action };
  if (subject.dimension === "project") return out;
  for (const o of overrides) {
    if (o.dimension !== subject.dimension || o.value !== subject.value) continue;
    if (o.budgetId !== null && o.budgetId !== budget.id) continue;
    if (o.expiresAt !== null && o.expiresAt.getTime() <= now.getTime()) continue;
    if (o.kind === "allowlist") out.exempt = true;
    else if (o.kind === "vip") out.action = "soft";
    else if (o.kind === "raise" && o.raiseMicro !== null && o.raiseMicro > out.limitMicro) out.limitMicro = o.raiseMicro;
  }
  return out;
}

/** An active `block` override (set manually or by the runaway-loop detector) for these tags. */
export function isBlocked(tags: EventTags, overrides: readonly Override[], now: Date): Override | null {
  for (const o of overrides) {
    if (o.kind !== "block") continue;
    if (o.expiresAt !== null && o.expiresAt.getTime() <= now.getTime()) continue;
    const v = o.dimension === "user" ? tags.userId : o.dimension === "org" ? tags.orgId : tags.feature;
    if (v !== null && v === o.value) return o;
  }
  return null;
}

export const ALERT_THRESHOLDS_PCT = [50, 80, 100] as const;

/** Thresholds crossed by moving spend from `before` to `after` (before < T <= after). */
export function crossedThresholds(before: bigint, after: bigint, limitMicro: bigint): number[] {
  if (limitMicro <= 0n || after <= before) return [];
  const out: number[] = [];
  for (const pct of ALERT_THRESHOLDS_PCT) {
    const t = (limitMicro * BigInt(pct) + 99n) / 100n; // ceil
    if (before < t && after >= t) out.push(pct);
  }
  return out;
}

/** Thresholds at or below `spent`. Reconciliation uses this to backfill alerts missed by a crash. */
export function reachedThresholds(spent: bigint, limitMicro: bigint): number[] {
  return crossedThresholds(-1n, spent, limitMicro);
}

/** Subjects at or above this share of their limit are published in the budget-state snapshot. */
export const HOT_PCT = 50n;

export function isHot(spent: bigint, limitMicro: bigint): boolean {
  return limitMicro > 0n && spent * 100n >= limitMicro * HOT_PCT;
}
