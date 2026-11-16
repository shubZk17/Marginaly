import type { Crossing } from "./counters";
import { rows, sql, type Tx } from "./db/client";
import { formatUsd } from "./money";

export interface AlertInput {
  projectId: string | null;
  kind: "budget_threshold" | "budget_exceeded" | "loop_detected" | "unpriced_model" | "first_event";
  severity: "info" | "warning" | "critical";
  title: string;
  body: Record<string, unknown>;
  /** At most one alert per workspace per key, ever. This is what makes alerting idempotent. */
  dedupeKey: string;
  /** Alerts sharing a cooldown key are not re-notified within the cooldown period. */
  cooldownKey?: string | null;
}

/**
 * Insert alerts plus their outbox rows in the caller's transaction. Duplicates (same dedupe
 * key) are silently skipped, so replays and the reconciliation job can call this freely.
 * Returns the number of new alerts.
 */
export async function insertAlerts(tx: Tx, workspaceId: string, inputs: readonly AlertInput[]): Promise<number> {
  if (!inputs.length) return 0;
  const payload = JSON.stringify(
    inputs.map((a) => ({
      project_id: a.projectId, kind: a.kind, severity: a.severity, title: a.title, body: a.body,
      dedupe_key: a.dedupeKey, cooldown_key: a.cooldownKey ?? null,
    })),
  );
  const res = await rows<{ n: bigint }>(
    tx,
    sql`with new_alerts as (
          insert into alerts (workspace_id, project_id, kind, severity, title, body, dedupe_key, cooldown_key)
          select ${workspaceId}::uuid, x.project_id, x.kind, x.severity, x.title, x.body, x.dedupe_key, x.cooldown_key
            from jsonb_to_recordset(${payload}::jsonb)
              as x(project_id uuid, kind text, severity text, title text, body jsonb, dedupe_key text, cooldown_key text)
          on conflict (workspace_id, dedupe_key) do nothing
          returning id
        ), queued as (
          insert into alert_outbox (workspace_id, alert_id) select ${workspaceId}::uuid, id from new_alerts returning 1
        )
        select count(*) as n from queued`,
  );
  return Number(res[0]?.n ?? 0n);
}

function subjectLabel(c: Crossing): string {
  if (c.subject.dimension === "project") return "the whole project";
  return `${c.subject.dimension} ${c.subject.value}`;
}

export function budgetAlert(c: Crossing): AlertInput {
  const exceeded = c.pct >= 100;
  const blocked = exceeded && c.action === "hard";
  return {
    projectId: c.budget.projectId,
    kind: exceeded ? "budget_exceeded" : "budget_threshold",
    severity: blocked ? "critical" : "warning",
    title: exceeded
      ? `${subjectLabel(c)} ${blocked ? "hit the hard cap" : "exceeded the budget"} "${c.budget.name}" (${formatUsd(c.limitMicro)}/${c.budget.window})`
      : `${subjectLabel(c)} reached ${c.pct}% of "${c.budget.name}" (${formatUsd(c.limitMicro)}/${c.budget.window})`,
    body: {
      budget_id: c.budget.id, budget_name: c.budget.name, scope: c.budget.scope, dimension: c.subject.dimension,
      value: c.subject.value, pct: c.pct, spent_micro: c.spentMicro.toString(), limit_micro: c.limitMicro.toString(),
      action: c.action, window: c.window, reset_at: c.resetAt.toISOString(),
    },
    dedupeKey: `budget:${c.budget.id}:${c.window}:${c.subject.field}:${c.pct}`,
  };
}
