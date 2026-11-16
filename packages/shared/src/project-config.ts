import type { Budget, Override, PlanOf } from "./budgets";
import { rows, sql, type Database } from "./db/client";
import { keys, type Redis } from "./redis";
import { loopDetectorConfigSchema, type LoopDetectorConfig } from "./schemas";

/** Everything the hot paths need to enforce guardrails for one project. */
export interface ProjectConfig {
  workspaceId: string;
  projectId: string;
  budgets: Budget[];
  overrides: Override[];
  detector: LoopDetectorConfig;
}

interface Wire {
  workspaceId: string;
  projectId: string;
  budgets: (Omit<Budget, "thresholdMicro"> & { thresholdMicro: string })[];
  overrides: (Omit<Override, "raiseMicro" | "expiresAt"> & { raiseMicro: string | null; expiresAt: string | null })[];
  detector: LoopDetectorConfig;
}

function toWire(c: ProjectConfig): Wire {
  return {
    ...c,
    budgets: c.budgets.map((b) => ({ ...b, thresholdMicro: b.thresholdMicro.toString() })),
    overrides: c.overrides.map((o) => ({
      ...o,
      raiseMicro: o.raiseMicro?.toString() ?? null,
      expiresAt: o.expiresAt?.toISOString() ?? null,
    })),
  };
}

function fromWire(w: Wire): ProjectConfig {
  return {
    ...w,
    budgets: w.budgets.map((b) => ({ ...b, thresholdMicro: BigInt(b.thresholdMicro) })),
    overrides: w.overrides.map((o) => ({
      ...o,
      raiseMicro: o.raiseMicro === null ? null : BigInt(o.raiseMicro),
      expiresAt: o.expiresAt === null ? null : new Date(o.expiresAt),
    })),
  };
}

export async function loadProjectConfigFromDb(database: Database, workspaceId: string, projectId: string): Promise<ProjectConfig> {
  return database.withWorkspace(workspaceId, async (tx) => {
    const budgets = await rows<{
      id: string; name: string; scope: Budget["scope"]; scope_value: string | null; window: Budget["window"];
      threshold_micro: bigint; action: Budget["action"]; fail_mode: Budget["failMode"];
    }>(tx, sql`select id, name, scope, scope_value, "window", threshold_micro, action, fail_mode
                 from budgets where project_id = ${projectId} and enabled order by created_at`);
    const overrides = await rows<{
      id: string; dimension: Override["dimension"]; value: string; kind: Override["kind"]; budget_id: string | null;
      raise_micro: bigint | null; expires_at: Date | null;
    }>(tx, sql`select id, dimension, value, kind, budget_id, raise_micro, expires_at
                 from budget_overrides where project_id = ${projectId} and (expires_at is null or expires_at > now())`);
    const [project] = await rows<{ settings: { loopDetector?: unknown } }>(tx, sql`select settings from projects where id = ${projectId}`);
    return {
      workspaceId,
      projectId,
      budgets: budgets.map((b) => ({
        id: b.id, projectId, name: b.name, scope: b.scope, scopeValue: b.scope_value, window: b.window,
        thresholdMicro: b.threshold_micro, action: b.action, failMode: b.fail_mode,
      })),
      overrides: overrides.map((o) => ({
        id: o.id, dimension: o.dimension, value: o.value, kind: o.kind, budgetId: o.budget_id,
        raiseMicro: o.raise_micro, expiresAt: o.expires_at,
      })),
      detector: loopDetectorConfigSchema.parse(project?.settings?.loopDetector ?? {}),
    };
  });
}

const REDIS_TTL_SECONDS = 30;
const LOCAL_TTL_MS = 3_000;
const local = new Map<string, { at: number; config: ProjectConfig }>();

/**
 * Cached project guardrail config: process memory (3s) -> Redis (30s) -> Postgres.
 * The web app deletes the Redis entry on every change, so edits take effect within seconds.
 * Redis being down falls through to Postgres.
 */
export async function getProjectConfig(
  database: Database,
  redis: Redis,
  workspaceId: string,
  projectId: string,
): Promise<ProjectConfig> {
  const hit = local.get(projectId);
  const now = Date.now();
  if (hit && now - hit.at < LOCAL_TTL_MS) return hit.config;
  let config: ProjectConfig | null = null;
  try {
    const cached = await redis.get(keys.projectConfig(projectId));
    if (cached) config = fromWire(JSON.parse(cached) as Wire);
  } catch {
    // fall through to Postgres
  }
  if (!config) {
    config = await loadProjectConfigFromDb(database, workspaceId, projectId);
    redis.set(keys.projectConfig(projectId), JSON.stringify(toWire(config)), "EX", REDIS_TTL_SECONDS).catch(() => undefined);
  }
  local.set(projectId, { at: now, config });
  if (local.size > 5_000) local.clear();
  return config;
}

export async function invalidateProjectConfig(redis: Redis, projectId: string): Promise<void> {
  local.delete(projectId);
  await redis.del(keys.projectConfig(projectId), keys.budgetState(projectId)).catch(() => undefined);
}

/** Test hook. */
export function clearLocalConfigCache(): void {
  local.clear();
}

export interface EntityRef {
  kind: "user" | "org";
  id: string;
}

/**
 * Plan lookup for the given entities, needed only when the project has plan-scoped budgets.
 * With `redis`, results (including "no plan") are cached per entity for 60s.
 */
export async function resolvePlans(
  database: Database,
  workspaceId: string,
  projectId: string,
  entities: EntityRef[],
  redis?: Redis,
): Promise<PlanOf> {
  const found = new Map<string, string>();
  const unique = [...new Map(entities.map((e) => [`${e.kind}:${e.id}`, e])).values()];
  let missing = unique;
  if (redis && unique.length) {
    try {
      const cached = await redis.mget(unique.map((e) => keys.entityPlan(projectId, e.kind, e.id)));
      missing = [];
      unique.forEach((e, i) => {
        const v = cached[i];
        if (v === null || v === undefined) missing.push(e);
        else if (v !== "") found.set(`${e.kind}:${e.id}`, v);
      });
    } catch {
      missing = unique;
    }
  }
  if (missing.length) {
    const res = await database.withWorkspace(workspaceId, (tx) =>
      rows<{ kind: string; external_id: string; plan_id: string }>(
        tx,
        sql`select ep.kind, ep.external_id, ep.plan_id from entity_plans ep
              join unnest(${sql.param(missing.map((e) => e.kind))}::text[], ${sql.param(missing.map((e) => e.id))}::text[]) as q(kind, external_id)
                on q.kind = ep.kind and q.external_id = ep.external_id
             where ep.project_id = ${projectId}`,
      ),
    );
    const got = new Map(res.map((r) => [`${r.kind}:${r.external_id}`, r.plan_id]));
    for (const [k, v] of got) found.set(k, v);
    if (redis) {
      const pipe = redis.pipeline();
      for (const e of missing) pipe.set(keys.entityPlan(projectId, e.kind, e.id), got.get(`${e.kind}:${e.id}`) ?? "", "EX", 60);
      pipe.exec().catch(() => undefined);
    }
  }
  return (kind, externalId) => found.get(`${kind}:${externalId}`);
}

export const noPlans: PlanOf = () => undefined;
