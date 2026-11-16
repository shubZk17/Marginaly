import { randomUUID } from "node:crypto";
import { uuidv7, type UsageEvent } from "../packages/shared/src";
import { generateProjectKey } from "../packages/shared/src/crypto";
import { createDatabase, rows, sql, type Database } from "../packages/shared/src/db/client";
import { postgresEventStore } from "../packages/shared/src/event-store";
import { createLogger } from "../packages/shared/src/log";
import { createMetrics } from "../packages/shared/src/metrics";
import { cachedPriceBook } from "../packages/shared/src/prices";
import { clearLocalKeyCache } from "../packages/shared/src/project-auth";
import { clearLocalConfigCache } from "../packages/shared/src/project-config";
import { createRedis, type Redis } from "../packages/shared/src/redis";
import type { WorkerContext } from "../apps/worker/src/context";

export interface TestEnv {
  app: Database;
  system: Database;
  redis: Redis;
  ctx: WorkerContext;
  close(): Promise<void>;
}

export function testEnv(): TestEnv {
  const app = createDatabase(process.env.DATABASE_URL!, { max: 12 });
  const system = createDatabase(process.env.DATABASE_URL_SYSTEM!, { max: 4 });
  const redis = createRedis(process.env.REDIS_URL!);
  const ctx: WorkerContext = {
    app, system, redis, store: postgresEventStore, prices: cachedPriceBook(app, 0),
    log: createLogger("test"), metrics: createMetrics(`test-${randomUUID()}`),
  };
  return {
    app, system, redis, ctx,
    async close() {
      redis.disconnect();
      await Promise.all([app.close(), system.close()]);
    },
  };
}

export interface Tenant {
  workspaceId: string;
  projectId: string;
  userId: string;
  key: string;
  keyHash: string;
}

/** A fresh workspace + owner + project + project key, created through the system role. */
export async function createTenant(system: Database, opts: { name?: string; quota?: number; rate?: number } = {}): Promise<Tenant> {
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const userId = randomUUID();
  const { key, hash, prefix } = generateProjectKey("prod");
  await system.db.transaction(async (tx) => {
    await tx.execute(sql`insert into users (id, email, name) values (${userId}, ${`owner-${userId}@example.test`}, 'Test Owner')`);
    await tx.execute(sql`insert into workspaces (id, name, ingest_quota_month, ingest_rate_per_sec)
                         values (${workspaceId}, ${opts.name ?? "Test workspace"}, ${opts.quota ?? 1_000_000}, ${opts.rate ?? 100_000})`);
    await tx.execute(sql`insert into workspace_members (workspace_id, user_id, role) values (${workspaceId}, ${userId}, 'owner')`);
    await tx.execute(sql`insert into projects (id, workspace_id, name) values (${projectId}, ${workspaceId}, 'Test project')`);
    await tx.execute(sql`insert into project_keys (workspace_id, project_id, key_hash, prefix) values (${workspaceId}, ${projectId}, ${hash}, ${prefix})`);
  });
  return { workspaceId, projectId, userId, key, keyHash: hash };
}

export function makeEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    event_id: uuidv7(), ts: Date.now(), provider: "openai", model: "gpt-4o-mini", tokens_in: 1000, tokens_out: 500,
    tokens_cached: 0, latency_ms: 420, status: "ok", user_id: "user_1", org_id: null, feature: "chat", tags: {},
    ...overrides,
  };
}

export async function addBudget(
  system: Database, tenant: Tenant,
  b: { scope: string; scopeValue?: string | null; window?: string; thresholdMicro: bigint; action?: string; failMode?: string; name?: string },
): Promise<string> {
  const [r] = await rows<{ id: string }>(
    system.db,
    sql`insert into budgets (workspace_id, project_id, name, scope, scope_value, "window", threshold_micro, action, fail_mode)
        values (${tenant.workspaceId}, ${tenant.projectId}, ${b.name ?? "test budget"}, ${b.scope}, ${b.scopeValue ?? null},
                ${b.window ?? "day"}, ${b.thresholdMicro}, ${b.action ?? "soft"}, ${b.failMode ?? "open"})
        returning id`,
  );
  clearLocalConfigCache();
  return r!.id;
}

export async function rollupTotal(system: Database, projectId: string, table: "rollup_daily" | "rollup_hourly" = "rollup_daily") {
  const [r] = await rows<{ cost: bigint; requests: bigint; tokens_in: bigint; unpriced: bigint }>(
    system.db,
    sql`select coalesce(sum(cost_micro), 0)::bigint as cost, coalesce(sum(requests), 0)::bigint as requests,
               coalesce(sum(tokens_in), 0)::bigint as tokens_in, coalesce(sum(unpriced_requests), 0)::bigint as unpriced
          from ${sql.raw(table)} where project_id = ${projectId} and dimension = 'total'`,
  );
  return r!;
}

export async function resetCaches(redis: Redis): Promise<void> {
  clearLocalConfigCache();
  clearLocalKeyCache();
  await redis.flushdb();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
