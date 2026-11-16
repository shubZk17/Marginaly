import { randomUUID } from "node:crypto";
import { eventsBodySchema, MAX_BODY_BYTES, usageEventSchema, type UsageEvent } from "@marginly/shared";
import { buildBudgetState } from "@marginly/shared/counters";
import { sql, type Database } from "@marginly/shared/db/client";
import { envInt } from "@marginly/shared/env";
import type { Logger } from "@marginly/shared/log";
import type { Metrics } from "@marginly/shared/metrics";
import type { CachedPriceBook } from "@marginly/shared/prices";
import { authenticateProjectKey, extractProjectKey, type ProjectAuth } from "@marginly/shared/project-auth";
import { getProjectConfig } from "@marginly/shared/project-config";
import type { IngestJob } from "@marginly/shared/queue";
import { keys, RATE_LUA, type Redis } from "@marginly/shared/redis";
import type { Queue } from "bullmq";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";

export interface CollectorDeps {
  database: Database;
  redis: Redis;
  queue: Pick<Queue<IngestJob>, "add">;
  prices: CachedPriceBook;
  log: Logger;
  metrics: Metrics;
}

type Env = { Variables: { requestId: string; auth: ProjectAuth } };

const error = (c: Context, status: 400 | 401 | 403 | 413 | 429 | 503, code: string, message: string, extra: Record<string, unknown> = {}) =>
  c.json({ error: { code, message, ...extra } }, status);

/**
 * The collector is stateless: every request is authenticated, validated, rate-limited and
 * handed to the queue. It never touches tenant tables, so it stays fast and can scale out.
 */
export function createCollector(deps: CollectorDeps): Hono<Env> {
  const { database, redis, queue, log, metrics } = deps;
  const acceptDaysBack = envInt("INGEST_ACCEPT_DAYS_BACK", 7);
  const app = new Hono<Env>();

  app.use("*", async (c, next) => {
    const requestId = c.req.header("x-request-id")?.slice(0, 64) || randomUUID();
    c.set("requestId", requestId);
    c.header("x-request-id", requestId);
    const start = performance.now();
    await next();
    const ms = performance.now() - start;
    const route = c.req.routePath || "unknown";
    metrics.httpDuration.observe({ route, status: String(c.res.status) }, ms);
    if (route === "/v1/events") {
      // Rolling latency histogram in Redis so the admin console can show ingest p95 across instances.
      const minute = Math.floor(Date.now() / 60_000);
      const bucket = [5, 10, 25, 50, 100, 250, 500, 1000].find((b) => ms <= b) ?? 9999;
      redis.pipeline().hincrby(keys.metricIngestLatency(minute), String(bucket), 1).expire(keys.metricIngestLatency(minute), 3_600).exec().catch(() => undefined);
    }
    if (c.res.status >= 500) log.error("request failed", { request_id: requestId, route, status: c.res.status });
  });

  // Browser SDK usage is not a goal, but harmless: keys are write-only for events.
  app.use("/v1/*", cors({ origin: "*", allowHeaders: ["authorization", "content-type", "x-marginly-key", "if-none-match"], maxAge: 86_400 }));

  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/ready", async (c) => {
    try {
      await Promise.all([database.db.execute(sql`select 1`), redis.ping()]);
      return c.json({ ready: true });
    } catch (err) {
      return c.json({ ready: false, error: (err as Error).message }, 503);
    }
  });
  app.get("/metrics", async (c) => c.text(await metrics.registry.metrics(), 200, { "content-type": metrics.registry.contentType }));

  const requireKey = async (c: Context<Env>, next: () => Promise<void>) => {
    const key = extractProjectKey({ get: (n) => c.req.header(n) });
    if (!key) {
      metrics.ingestErrors.inc({ reason: "unauthenticated" });
      return error(c, 401, "unauthenticated", "Send your project key as: Authorization: Bearer mk_...");
    }
    let auth: ProjectAuth | null;
    try {
      auth = await authenticateProjectKey(database, redis, key);
    } catch (err) {
      log.error("key lookup failed", { request_id: c.get("requestId"), err });
      return error(c, 503, "unavailable", "Marginly is temporarily unavailable; the SDK will retry");
    }
    if (!auth) {
      metrics.ingestErrors.inc({ reason: "unknown_key" });
      return error(c, 401, "unauthenticated", "Unknown project key");
    }
    if (!auth.usable) {
      metrics.ingestErrors.inc({ reason: "key_disabled" });
      return error(c, 403, "key_disabled", "This key is revoked or its workspace is suspended");
    }
    c.set("auth", auth);
    await next();
  };

  /** Per-project (and per-workspace) fixed-window limit on events/second. Redis trouble = allow (fail-open). */
  const overRate = async (auth: ProjectAuth, count: number): Promise<boolean> => {
    const second = Math.floor(Date.now() / 1000);
    try {
      const [project, workspace] = await Promise.all([
        redis.eval(RATE_LUA, 1, keys.rateLimit(auth.projectId, second), count, 3) as Promise<number>,
        redis.eval(RATE_LUA, 1, keys.workspaceRate(auth.workspaceId, second), count, 3) as Promise<number>,
      ]);
      return project > auth.ingestRatePerSec || workspace > auth.ingestRatePerSec * 2;
    } catch {
      return false;
    }
  };

  /** Monthly free-tier quota per workspace, counted in events. */
  const overQuota = async (auth: ProjectAuth, count: number): Promise<boolean> => {
    const month = new Date().toISOString().slice(0, 7);
    try {
      const used = (await redis.eval(RATE_LUA, 1, keys.quota(auth.workspaceId, month), count, 86_400 * 40)) as number;
      return used > auth.ingestQuotaMonth;
    } catch {
      return false;
    }
  };

  app.post(
    "/v1/events",
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => error(c, 413, "payload_too_large", `Body exceeds ${MAX_BODY_BYTES} bytes; send smaller batches`) }),
    requireKey,
    async (c) => {
      const auth = c.get("auth");
      let json: unknown;
      try {
        json = await c.req.json();
      } catch {
        metrics.ingestErrors.inc({ reason: "invalid_json" });
        return error(c, 400, "invalid_json", "Body must be JSON");
      }
      // Accept {events:[...]}, a bare array, or a single event object.
      const wrapped = Array.isArray(json) ? { events: json } : json && typeof json === "object" && "events" in json ? json : { events: [json] };
      const body = eventsBodySchema.safeParse(wrapped);
      if (!body.success) {
        metrics.ingestErrors.inc({ reason: "invalid_body" });
        return error(c, 400, "invalid_body", "Expected {\"events\": [...]} with 1-1000 events");
      }

      if (await overRate(auth, body.data.events.length)) {
        metrics.ingestErrors.inc({ reason: "rate_limited" });
        c.header("retry-after", "1");
        return error(c, 429, "rate_limited", `Ingest rate limit is ${auth.ingestRatePerSec} events/second per project`);
      }

      const now = Date.now();
      const oldest = now - acceptDaysBack * 86_400_000;
      const newest = now + 3_600_000;
      const accepted: UsageEvent[] = [];
      const rejected: { index: number; reason: string }[] = [];
      body.data.events.forEach((raw, index) => {
        const parsed = usageEventSchema.safeParse(raw);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          rejected.push({ index, reason: `${issue?.path.join(".") || "event"}: ${issue?.message ?? "invalid"}` });
        } else if (parsed.data.ts < oldest || parsed.data.ts > newest) {
          rejected.push({ index, reason: `ts: outside the accepted window (${acceptDaysBack} days back, 1 hour ahead)` });
        } else {
          accepted.push(parsed.data);
        }
      });
      if (rejected.length) metrics.ingestEvents.inc({ outcome: "rejected" }, rejected.length);

      if (accepted.length) {
        if (await overQuota(auth, accepted.length)) {
          metrics.ingestErrors.inc({ reason: "quota_exceeded" });
          return error(c, 429, "quota_exceeded", "Monthly event quota for this workspace is used up", { quota: auth.ingestQuotaMonth });
        }
        try {
          await queue.add("batch", { workspaceId: auth.workspaceId, projectId: auth.projectId, receivedAt: now, events: accepted });
        } catch (err) {
          metrics.ingestErrors.inc({ reason: "enqueue_failed" });
          log.error("enqueue failed", { request_id: c.get("requestId"), err });
          return error(c, 503, "unavailable", "Could not queue events; the SDK will retry");
        }
        metrics.ingestEvents.inc({ outcome: "accepted" }, accepted.length);
      }
      // 202: queued, not yet stored. Delivery is at-least-once; resending the same event_id is safe.
      return c.json({ accepted: accepted.length, rejected }, accepted.length || !rejected.length ? 202 : 400);
    },
  );

  app.get("/v1/budget-state", requireKey, async (c) => {
    const auth = c.get("auth");
    try {
      let cached = await redis.get(keys.budgetState(auth.projectId));
      if (!cached) {
        const config = await getProjectConfig(database, redis, auth.workspaceId, auth.projectId);
        const built = await buildBudgetState(redis, config, await deps.prices.current());
        cached = JSON.stringify(built);
        await redis.set(keys.budgetState(auth.projectId), cached, "EX", 3);
      }
      const { body, etag } = JSON.parse(cached) as { body: string; etag: string };
      c.header("etag", etag);
      c.header("cache-control", "private, max-age=0, must-revalidate");
      if (c.req.header("if-none-match") === etag) return c.body(null, 304);
      return c.body(body, 200, { "content-type": "application/json" });
    } catch (err) {
      // The SDK treats any failure here as "state unknown": fail-open unless a budget is fail-closed.
      log.error("budget-state failed", { request_id: c.get("requestId"), err });
      return error(c, 503, "unavailable", "Budget state is temporarily unavailable");
    }
  });

  app.notFound((c) => c.json({ error: { code: "not_found", message: "Unknown route" } }, 404));
  app.onError((err, c) => {
    log.error("unhandled error", { request_id: c.get("requestId"), err });
    return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
  });
  return app;
}
