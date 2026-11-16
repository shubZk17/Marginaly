import { computeCostMicro, dayBucket, dimensionValues, hourBucket, type RollupDelta } from "@marginly/shared";
import { rows, sql } from "@marginly/shared/db/client";
import { envInt } from "@marginly/shared/env";
import type { WorkerContext } from "../context";

/** Create partitions for the ingest accept window and drop/expire data past retention. */
export async function partitionsAndRetention(ctx: WorkerContext): Promise<{ created: number; dropped: number; expired: number }> {
  const back = envInt("INGEST_ACCEPT_DAYS_BACK", 7) + 1;
  const maxRetention = envInt("RETENTION_DAYS_MAX", 90);
  const [c] = await rows<{ n: number }>(
    ctx.system.db,
    sql`select ensure_usage_partitions((now() at time zone 'utc')::date - ${back}::int, (now() at time zone 'utc')::date + 2) as n`,
  );
  // Whole partitions past the longest retention are dropped (cheap, no bloat).
  const [d] = await rows<{ n: number }>(
    ctx.system.db,
    sql`select drop_usage_partitions_before((now() at time zone 'utc')::date - ${maxRetention}::int) as n`,
  );
  // Workspaces on a shorter retention (free tier) have their older rows deleted from shared partitions.
  const expired = await ctx.system.db.execute(sql`
    delete from usage_events e using workspaces w
     where e.workspace_id = w.id and w.retention_days < ${maxRetention}
       and e.ts < now() - make_interval(days => w.retention_days)`);
  // Projects whose workspace was deleted in the app (queued by the web app; raw events have no FK to cascade).
  const deletedProjects = await ctx.redis.spop("deleted-projects", 1_000).catch(() => [] as string[]);
  if (deletedProjects.length) {
    await ctx.system.db.execute(sql`delete from usage_events where project_id = any(${sql.param(deletedProjects)}::uuid[])`);
  }
  await ctx.system.db.execute(sql`delete from rollup_hourly where bucket < now() - interval '35 days'`);
  await ctx.system.db.execute(sql`delete from sessions where expires_at < now()`);
  return { created: c?.n ?? 0, dropped: d?.n ?? 0, expired: expired.rowCount ?? 0 };
}

interface UnpricedRow {
  workspace_id: string; project_id: string; event_id: string; ts: Date; provider: string; model: string;
  tokens_in: number; tokens_out: number; tokens_cached: number; status: string; user_id: string | null;
  org_id: string | null; feature: string | null;
}

/**
 * Backfill: when a price is added, price the events that arrived before it existed.
 * Only rows with priced = false are touched, and the rollup delta (cost added, unpriced count
 * removed) is applied in the same transaction, so re-running this job changes nothing.
 * Redis budget counters pick the new spend up through reconciliation.
 */
export async function repriceUnpriced(ctx: WorkerContext, batchSize = 2_000): Promise<{ repriced: number }> {
  ctx.prices.invalidate();
  const book = await ctx.prices.get();
  const models = await rows<{ provider: string; model: string }>(
    ctx.system.db,
    sql`select distinct provider, model from usage_events where not priced`,
  );
  let repriced = 0;
  for (const m of models) {
    for (;;) {
      const batch = await rows<UnpricedRow>(
        ctx.system.db,
        sql`select workspace_id, project_id, event_id, ts, provider, model, tokens_in, tokens_out, tokens_cached, status,
                   user_id, org_id, feature
              from usage_events where not priced and provider = ${m.provider} and model = ${m.model}
             order by ts limit ${batchSize}`,
      );
      const updates = batch.flatMap((r) => {
        const price = book.find(r.provider, r.model, r.ts);
        return price ? [{ row: r, cost: computeCostMicro(price, { tokensIn: r.tokens_in, tokensOut: r.tokens_out, tokensCached: r.tokens_cached }) }] : [];
      });
      if (!updates.length) break;

      await ctx.system.db.transaction(async (tx) => {
        const payload = JSON.stringify(
          updates.map((u) => ({ project_id: u.row.project_id, event_id: u.row.event_id, ts: u.row.ts.toISOString(), cost: u.cost.toString() })),
        );
        const changed = await rows<{ event_id: string; ts: Date }>(
          tx,
          sql`update usage_events e set cost_micro = x.cost, priced = true
                from jsonb_to_recordset(${payload}::jsonb) as x(project_id uuid, event_id uuid, ts timestamptz, cost bigint)
               where e.project_id = x.project_id and e.event_id = x.event_id and e.ts = x.ts and not e.priced
              returning e.event_id, e.ts`,
        );
        const changedIds = new Set(changed.map((c) => `${c.event_id}|${c.ts.getTime()}`));
        for (const [table, bucketOf] of [["rollup_hourly", hourBucket], ["rollup_daily", dayBucket]] as const) {
          const deltas = new Map<string, Pick<RollupDelta, "projectId" | "dimension" | "dimensionValue" | "bucket" | "costMicro" | "unpricedRequests">>();
          for (const u of updates) {
            if (!changedIds.has(`${u.row.event_id}|${u.row.ts.getTime()}`)) continue;
            const bucket = bucketOf(u.row.ts);
            for (const [dimension, dimensionValue] of dimensionValues({
              provider: u.row.provider, model: u.row.model, userId: u.row.user_id, orgId: u.row.org_id, feature: u.row.feature,
            })) {
              const k = `${u.row.project_id}|${dimension}|${dimensionValue}|${bucket.getTime()}`;
              const d = deltas.get(k) ?? { projectId: u.row.project_id, dimension, dimensionValue, bucket, costMicro: 0n, unpricedRequests: 0n };
              d.costMicro += u.cost;
              d.unpricedRequests += 1n;
              deltas.set(k, d);
            }
          }
          const list = [...deltas.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, d]) => ({
            project_id: d.projectId, dimension: d.dimension, dimension_value: d.dimensionValue, bucket: d.bucket.toISOString(),
            cost: d.costMicro.toString(), n: d.unpricedRequests.toString(),
          }));
          if (!list.length) continue;
          await tx.execute(sql`
            update ${sql.raw(table)} r set cost_micro = r.cost_micro + x.cost, unpriced_requests = r.unpriced_requests - x.n
              from jsonb_to_recordset(${JSON.stringify(list)}::jsonb)
                as x(project_id uuid, dimension text, dimension_value text, bucket timestamptz, cost bigint, n bigint)
             where r.project_id = x.project_id and r.dimension = x.dimension and r.dimension_value = x.dimension_value and r.bucket = x.bucket`);
        }
        repriced += changed.length;
      });
      if (batch.length < batchSize) break;
    }
  }
  if (repriced) ctx.log.info("repriced previously unpriced events", { repriced });
  return { repriced };
}
