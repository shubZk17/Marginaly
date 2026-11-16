import { aggregateRollups, type EventTags } from "@marginly/shared";
import { budgetAlert, insertAlerts, type AlertInput } from "@marginly/shared/alerts";
import { applySpend } from "@marginly/shared/counters";
import { sql } from "@marginly/shared/db/client";
import type { EventRow, StoredEvent } from "@marginly/shared/event-store";
import { getProjectConfig, noPlans, resolvePlans, type EntityRef } from "@marginly/shared/project-config";
import type { IngestJob } from "@marginly/shared/queue";
import { keys } from "@marginly/shared/redis";
import type { WorkerContext } from "./context";
import { runLoopDetector } from "./detector";

export interface BatchResult {
  received: number;
  inserted: number;
  duplicates: number;
  unpriced: number;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Ingest one batch.
 *
 * Inside ONE transaction, scoped to the batch's workspace:
 *   a) price each event from the price table at the event's own timestamp
 *   b) INSERT ... ON CONFLICT DO NOTHING RETURNING
 *   c) fold ONLY the returned (actually inserted) rows into rollup upserts
 *   d) write alerts known at this point to alert_outbox
 * Replaying the batch any number of times is therefore a no-op: duplicates return no rows,
 * so nothing is added to rollups a second time.
 *
 * After commit (best effort; never fails the job): Redis budget counters, threshold alerts,
 * runaway-loop detection. If this part is lost, the reconciliation job rebuilds counters and
 * backfills alerts from the committed rollups.
 */
export async function processBatch(ctx: WorkerContext, job: IngestJob): Promise<BatchResult> {
  const inserted = await commitBatch(ctx, job);
  if (inserted.length) await afterCommit(ctx, job, inserted);

  const unpriced = inserted.filter((r) => r.costMicro === null).length;
  ctx.metrics.ingestEvents.inc({ outcome: "inserted" }, inserted.length);
  ctx.metrics.ingestEvents.inc({ outcome: "duplicate" }, job.events.length - inserted.length);
  if (unpriced) ctx.metrics.ingestEvents.inc({ outcome: "unpriced" }, unpriced);
  return { received: job.events.length, inserted: inserted.length, duplicates: job.events.length - inserted.length, unpriced };
}

/** The transactional half of the pipeline (steps a-d). Returns the rows that were actually inserted. */
export async function commitBatch(ctx: WorkerContext, job: IngestJob): Promise<StoredEvent[]> {
  const { workspaceId, projectId } = job;
  const book = await ctx.prices.get();
  const priced: EventRow[] = job.events.map((e) => {
    const ts = new Date(e.ts);
    return {
      eventId: e.event_id,
      ts,
      provider: e.provider,
      model: e.model,
      tokensIn: e.tokens_in,
      tokensOut: e.tokens_out,
      tokensCached: e.tokens_cached,
      costMicro: book.cost(e.provider, e.model, ts, { tokensIn: e.tokens_in, tokensOut: e.tokens_out, tokensCached: e.tokens_cached }),
      latencyMs: e.latency_ms,
      status: e.status,
      userId: e.user_id,
      orgId: e.org_id,
      feature: e.feature,
      tags: e.tags,
    };
  });

  return ctx.app.withWorkspace(workspaceId, async (tx) => {
    const rowsIn = await ctx.store.insertEvents(tx, workspaceId, projectId, priced);
    if (!rowsIn.length) return rowsIn;

    const { hourly, daily } = aggregateRollups(rowsIn);
    await ctx.store.addRollups(tx, "hourly", hourly);
    await ctx.store.addRollups(tx, "daily", daily);

    // Entities seen (users / orgs). last_seen is only bumped hourly to avoid churning hot rows.
    const entities = new Map<string, { kind: string; external_id: string; first: string; last: string }>();
    for (const r of rowsIn) {
      for (const [kind, id] of [["user", r.userId], ["org", r.orgId]] as const) {
        if (!id) continue;
        const k = `${kind}\u0000${id}`;
        const iso = r.ts.toISOString();
        const cur = entities.get(k);
        if (!cur) entities.set(k, { kind, external_id: id, first: iso, last: iso });
        else {
          if (iso < cur.first) cur.first = iso;
          if (iso > cur.last) cur.last = iso;
        }
      }
    }
    if (entities.size) {
      const list = [...entities.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
      await tx.execute(sql`
        insert into entities as e (workspace_id, project_id, kind, external_id, first_seen, last_seen)
        select ${workspaceId}::uuid, ${projectId}::uuid, x.kind, x.external_id, x.first, x.last
          from jsonb_to_recordset(${JSON.stringify(list)}::jsonb) as x(kind text, external_id text, first timestamptz, last timestamptz)
         order by x.kind, x.external_id
        on conflict (project_id, kind, external_id) do update
          set last_seen = greatest(e.last_seen, excluded.last_seen), first_seen = least(e.first_seen, excluded.first_seen)
          where e.last_seen < excluded.last_seen - interval '1 hour' or e.first_seen > excluded.first_seen`);
    }

    const newest = rowsIn.reduce((m, r) => (r.ts > m ? r.ts : m), rowsIn[0]!.ts);
    await tx.execute(sql`
      update projects set first_event_at = coalesce(first_event_at, now()), last_event_at = ${newest.toISOString()}::timestamptz
       where id = ${projectId} and (first_event_at is null or last_event_at is null
             or last_event_at < ${newest.toISOString()}::timestamptz - interval '30 seconds')`);

    // (d) alerts that are knowable inside the transaction: models we could not price.
    const unpricedModels = new Map<string, AlertInput>();
    for (const r of rowsIn) {
      if (r.costMicro !== null) continue;
      const model = `${r.provider}/${r.model}`;
      if (unpricedModels.has(model)) continue;
      unpricedModels.set(model, {
        projectId,
        kind: "unpriced_model",
        severity: "warning",
        title: `Unpriced model ${model}: its spend is not counted until a price is added`,
        body: { provider: r.provider, model: r.model },
        dedupeKey: `unpriced:${projectId}:${model}:${utcDay(r.ts)}`,
        cooldownKey: `unpriced:${projectId}:${model}`,
      });
    }
    await insertAlerts(tx, workspaceId, [...unpricedModels.values()]);
    return rowsIn;
  });

}

function tagsOf(r: StoredEvent): EventTags {
  return { userId: r.userId, orgId: r.orgId, feature: r.feature };
}

async function afterCommit(ctx: WorkerContext, job: IngestJob, inserted: StoredEvent[]): Promise<void> {
  const { workspaceId, projectId } = job;
  const now = Date.now();
  try {
    ctx.metrics.freshnessMs.observe(now - job.receivedAt);
    const config = await getProjectConfig(ctx.app, ctx.redis, workspaceId, projectId);

    let planOf = noPlans;
    if (config.budgets.some((b) => b.scope === "plan")) {
      const refs: EntityRef[] = [];
      for (const r of inserted) {
        if (r.userId) refs.push({ kind: "user", id: r.userId });
        if (r.orgId) refs.push({ kind: "org", id: r.orgId });
      }
      planOf = await resolvePlans(ctx.app, workspaceId, projectId, refs);
    }

    const crossings = await applySpend(
      ctx.redis,
      config,
      inserted.filter((r) => r.costMicro !== null).map((r) => ({ tags: tagsOf(r), costMicro: r.costMicro!, ts: r.ts })),
      planOf,
    );
    for (const r of inserted) ctx.metrics.enforcementLagMs.observe(Math.max(0, Date.now() - r.ts.getTime()));
    if (crossings.length) {
      await ctx.app.withWorkspace(workspaceId, (tx) => insertAlerts(tx, workspaceId, crossings.map(budgetAlert)));
    }

    await runLoopDetector(ctx, config, inserted);

    const pipe = ctx.redis.pipeline();
    pipe.set(keys.lastEvent(projectId), now.toString(), "EX", 86_400 * 7);
    pipe.incrby(keys.metricIngestCount(workspaceId, Math.floor(now / 3_600_000)), inserted.length);
    pipe.expire(keys.metricIngestCount(workspaceId, Math.floor(now / 3_600_000)), 86_400 * 2);
    await pipe.exec();
  } catch (err) {
    ctx.metrics.workerFailures.inc({ queue: "ingest-post-commit", final: "false" });
    ctx.log.warn("post-commit step failed; reconciliation will repair counters", { project_id: projectId, err });
  }
}
