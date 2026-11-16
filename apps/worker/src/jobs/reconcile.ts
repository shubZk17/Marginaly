import {
  effectiveLimit, isHot, reachedThresholds, subjectFromField, windowEnd, windowKey, windowStart, windowTtlSeconds,
  type Budget,
} from "@marginly/shared";
import { budgetAlert, insertAlerts, type AlertInput } from "@marginly/shared/alerts";
import { casSetCounter } from "@marginly/shared/counters";
import { rows, sql } from "@marginly/shared/db/client";
import { loadProjectConfigFromDb, type ProjectConfig } from "@marginly/shared/project-config";
import { keys } from "@marginly/shared/redis";
import type { WorkerContext } from "../context";

export interface ReconcileResult {
  budgets: number;
  fields: number;
  corrected: number;
  driftMicro: bigint;
}

/** Spend per counter field for one budget window, derived purely from Postgres daily rollups. */
async function truthFromRollups(ctx: WorkerContext, config: ProjectConfig, budget: Budget, now: Date): Promise<Map<string, bigint>> {
  const from = windowStart(budget.window, now).toISOString();
  const to = windowEnd(budget.window, now).toISOString();
  const inWindow = sql`r.project_id = ${config.projectId} and r.bucket >= ${from}::timestamptz and r.bucket < ${to}::timestamptz`;
  const query =
    budget.scope === "project"
      ? sql`select '_' as field, coalesce(sum(r.cost_micro), 0)::bigint as cost from rollup_daily r
             where ${inWindow} and r.dimension = 'total'`
      : budget.scope === "plan"
        ? sql`select (case ep.kind when 'org' then 'o:' else 'u:' end) || r.dimension_value as field, sum(r.cost_micro)::bigint as cost
                from rollup_daily r
                join entity_plans ep on ep.project_id = r.project_id and ep.kind = r.dimension and ep.external_id = r.dimension_value
               where ${inWindow} and ep.plan_id = ${budget.scopeValue}::uuid group by 1`
        : sql`select r.dimension_value as field, sum(r.cost_micro)::bigint as cost from rollup_daily r
               where ${inWindow} and r.dimension = ${budget.scope} and r.dimension_value <> ''
                 and (${budget.scopeValue}::text is null or r.dimension_value = ${budget.scopeValue})
               group by 1`;
  const res = await ctx.app.withWorkspace(config.workspaceId, (tx) => rows<{ field: string; cost: bigint }>(tx, query));
  return new Map(res.map((r) => [r.field, r.cost]));
}

/**
 * Compare every active budget counter in Redis with the value derived from Postgres rollups
 * and correct any drift. The same pass rebuilds counters from nothing after a Redis loss and
 * backfills threshold alerts that a crash between "commit" and "count" would have skipped.
 */
export async function reconcileCounters(ctx: WorkerContext, now: Date = new Date()): Promise<ReconcileResult> {
  const result: ReconcileResult = { budgets: 0, fields: 0, corrected: 0, driftMicro: 0n };
  const projects = await rows<{ workspace_id: string; project_id: string }>(
    ctx.system.db,
    sql`select distinct b.workspace_id, b.project_id from budgets b join workspaces w on w.id = b.workspace_id
         where b.enabled and w.status = 'active'`,
  );

  for (const p of projects) {
    const config = await loadProjectConfigFromDb(ctx.app, p.workspace_id, p.project_id);
    const alerts: AlertInput[] = [];
    for (const budget of config.budgets) {
      result.budgets++;
      const counterKey = keys.counter(budget.id, budget.window, now);
      const ttl = windowTtlSeconds(budget.window, now);
      // Read Redis BEFORE Postgres: the compare-and-set below then refuses to overwrite any
      // field a worker incremented while we were querying.
      const current = await ctx.redis.hgetall(counterKey);
      const truth = await truthFromRollups(ctx, config, budget, now);

      const hot: string[] = [];
      for (const field of new Set([...Object.keys(current), ...truth.keys()])) {
        result.fields++;
        const want = truth.get(field) ?? 0n;
        const have = current[field];
        const haveMicro = have === undefined ? 0n : BigInt(have);
        if (haveMicro !== want) {
          result.driftMicro += haveMicro > want ? haveMicro - want : want - haveMicro;
          if (await casSetCounter(ctx.redis, counterKey, field, have ?? null, want, ttl)) result.corrected++;
        }
        const subject = subjectFromField(budget, field);
        const eff = effectiveLimit(budget, subject, config.overrides, now);
        if (isHot(want, eff.limitMicro)) hot.push(field);
        if (eff.exempt) continue;
        for (const pct of reachedThresholds(want, eff.limitMicro)) {
          alerts.push(
            budgetAlert({
              budget, subject, pct, spentMicro: want, limitMicro: eff.limitMicro, action: eff.action,
              window: windowKey(budget.window, now), resetAt: windowEnd(budget.window, now),
            }),
          );
        }
      }
      if (hot.length) {
        const hk = keys.hot(budget.id, budget.window, now);
        await ctx.redis.pipeline().sadd(hk, ...hot).expire(hk, ttl).exec();
      }
    }
    // Deduplicated by key: alerts the pipeline already raised are skipped.
    if (alerts.length) await ctx.app.withWorkspace(p.workspace_id, (tx) => insertAlerts(tx, p.workspace_id, alerts));
  }

  ctx.metrics.counterDriftMicro.set(Number(result.driftMicro));
  ctx.metrics.counterCorrections.inc(result.corrected);
  await ctx.redis.set(
    keys.metricDrift,
    JSON.stringify({ at: now.toISOString(), budgets: result.budgets, fields: result.fields, corrected: result.corrected, drift_micro: result.driftMicro.toString() }),
    "EX", 3_600,
  );
  if (result.corrected) ctx.log.info("reconciled budget counters", { ...result });
  return result;
}
