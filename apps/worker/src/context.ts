import { createDatabase, type Database } from "@marginly/shared/db/client";
import { requireEnv } from "@marginly/shared/env";
import { postgresEventStore, type EventStore } from "@marginly/shared/event-store";
import { createLogger, type Logger } from "@marginly/shared/log";
import { createMetrics, type Metrics } from "@marginly/shared/metrics";
import { cachedPriceBook, type CachedPriceBook } from "@marginly/shared/prices";
import { createRedis, type Redis } from "@marginly/shared/redis";

export interface WorkerContext {
  /** App role: subject to RLS. Used for every per-tenant write, always inside withWorkspace. */
  app: Database;
  /** System role (BYPASSRLS): cross-tenant maintenance jobs only. */
  system: Database;
  redis: Redis;
  store: EventStore;
  prices: CachedPriceBook;
  log: Logger;
  metrics: Metrics;
}

export function createWorkerContext(overrides: Partial<WorkerContext> = {}): WorkerContext {
  const app = overrides.app ?? createDatabase(requireEnv("DATABASE_URL"), { max: 16, applicationName: "marginly-worker" });
  const system = overrides.system ?? createDatabase(requireEnv("DATABASE_URL_SYSTEM"), { max: 4, applicationName: "marginly-worker-system" });
  return {
    app,
    system,
    redis: overrides.redis ?? createRedis(requireEnv("REDIS_URL")),
    store: overrides.store ?? postgresEventStore,
    prices: overrides.prices ?? cachedPriceBook(app),
    log: overrides.log ?? createLogger("worker"),
    metrics: overrides.metrics ?? createMetrics("worker"),
  };
}

export async function closeWorkerContext(ctx: WorkerContext): Promise<void> {
  ctx.redis.disconnect();
  await Promise.all([ctx.app.close(), ctx.system.close()]);
}
