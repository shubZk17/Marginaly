import { evaluateLoop, formatUsd, type MinuteBucket } from "@marginly/shared";
import { insertAlerts, type AlertInput } from "@marginly/shared/alerts";
import { rows, sql } from "@marginly/shared/db/client";
import type { StoredEvent } from "@marginly/shared/event-store";
import { invalidateProjectConfig, type ProjectConfig } from "@marginly/shared/project-config";
import { keys } from "@marginly/shared/redis";
import type { WorkerContext } from "./context";

type TagDimension = "user" | "feature";

/** Trailing 7-day totals for a tag from hourly rollups, ending one hour ago so the current burst is excluded. */
async function baseline7d(ctx: WorkerContext, config: ProjectConfig, dimension: TagDimension, value: string): Promise<MinuteBucket> {
  const cacheKey = keys.loopBaseline(config.projectId, dimension, value);
  const cached = await ctx.redis.get(cacheKey);
  if (cached) {
    const [cost, req] = cached.split(":");
    return { costMicro: BigInt(cost!), requests: Number(req) };
  }
  const [r] = await ctx.app.withWorkspace(config.workspaceId, (tx) =>
    rows<{ cost: bigint | null; requests: bigint | null }>(
      tx,
      sql`select sum(cost_micro)::bigint as cost, sum(requests)::bigint as requests from rollup_hourly
           where project_id = ${config.projectId} and dimension = ${dimension} and dimension_value = ${value}
             and bucket >= now() - interval '7 days 1 hour' and bucket < date_trunc('hour', now() - interval '1 hour')`,
    ),
  );
  const total = { costMicro: r?.cost ?? 0n, requests: Number(r?.requests ?? 0n) };
  await ctx.redis.set(cacheKey, `${total.costMicro}:${total.requests}`, "EX", 3_600);
  return total;
}

/**
 * Runaway-loop detection. Each inserted event bumps a per-tag per-minute bucket in Redis;
 * a tag is only checked against its baseline (a Postgres read, cached for an hour) once the
 * bucket has passed an absolute floor, so the common path costs two Redis commands per tag.
 */
export async function runLoopDetector(ctx: WorkerContext, config: ProjectConfig, inserted: readonly StoredEvent[]): Promise<void> {
  const cfg = config.detector;
  if (!cfg.enabled) return;
  const minute = Math.floor(Date.now() / 60_000);
  const buckets = new Map<string, { dimension: TagDimension; value: string; cost: bigint; requests: number }>();
  for (const e of inserted) {
    for (const [dimension, value] of [["user", e.userId], ["feature", e.feature]] as const) {
      if (!value) continue;
      const k = `${dimension}\u0000${value}`;
      const b = buckets.get(k) ?? { dimension, value, cost: 0n, requests: 0 };
      b.cost += e.costMicro ?? 0n;
      b.requests += 1;
      buckets.set(k, b);
    }
  }
  if (!buckets.size) return;

  const list = [...buckets.values()];
  const pipe = ctx.redis.pipeline();
  for (const b of list) {
    const key = keys.loopMinute(config.projectId, b.dimension, b.value, minute);
    pipe.hincrby(key, "cost", b.cost.toString());
    pipe.hincrby(key, "req", b.requests);
    pipe.expire(key, 180);
  }
  const res = await pipe.exec();
  if (!res) return;

  const floorCost = BigInt(cfg.floorCostMicro);
  const alerts: AlertInput[] = [];
  const toBlock: { dimension: TagDimension; value: string }[] = [];
  for (const [i, b] of list.entries()) {
    const current: MinuteBucket = {
      costMicro: BigInt((res[i * 3]?.[1] as number | string | undefined) ?? 0),
      requests: Number(res[i * 3 + 1]?.[1] ?? 0),
    };
    if (current.costMicro <= floorCost && current.requests <= cfg.floorRequests) continue;
    const verdict = evaluateLoop(current, await baseline7d(ctx, config, b.dimension, b.value), cfg);
    if (!verdict.triggered) continue;
    const what = verdict.reason === "cost" ? `${formatUsd(current.costMicro)} in one minute` : `${current.requests} requests in one minute`;
    const vs = verdict.ratio === null ? "no prior baseline" : `${verdict.ratio.toFixed(0)}x its 7-day baseline`;
    alerts.push({
      projectId: config.projectId,
      kind: "loop_detected",
      severity: "critical",
      title: `Possible runaway loop: ${b.dimension} ${b.value} spent ${what} (${vs})${cfg.autoBlock ? `; auto-blocked for ${cfg.blockMinutes} min` : ""}`,
      body: {
        dimension: b.dimension, value: b.value, reason: verdict.reason, ratio: verdict.ratio,
        cost_micro: current.costMicro.toString(), requests: current.requests, auto_blocked: cfg.autoBlock,
      },
      // One alert per tag per 15 minutes.
      dedupeKey: `loop:${config.projectId}:${b.dimension}:${b.value}:${Math.floor(minute / 15)}`,
      cooldownKey: `loop:${config.projectId}:${b.dimension}:${b.value}`,
    });
    if (cfg.autoBlock) toBlock.push({ dimension: b.dimension, value: b.value });
  }
  if (!alerts.length) return;

  await ctx.app.withWorkspace(config.workspaceId, async (tx) => {
    await insertAlerts(tx, config.workspaceId, alerts);
    for (const t of toBlock) {
      // Idempotent: skip when an active block for this tag already exists.
      await tx.execute(sql`
        insert into budget_overrides (workspace_id, project_id, dimension, value, kind, expires_at, reason, created_by)
        select ${config.workspaceId}::uuid, ${config.projectId}::uuid, ${t.dimension}, ${t.value}, 'block',
               now() + make_interval(mins => ${cfg.blockMinutes}), 'Runaway loop detected', 'loop-detector'
         where not exists (select 1 from budget_overrides where project_id = ${config.projectId} and dimension = ${t.dimension}
                              and value = ${t.value} and kind = 'block' and (expires_at is null or expires_at > now()))`);
    }
  });
  if (toBlock.length) await invalidateProjectConfig(ctx.redis, config.projectId);
}
