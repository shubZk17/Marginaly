import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { uuidv7 } from "@marginly/shared";
import { sql } from "@marginly/shared/db/client";
import { createLogger } from "@marginly/shared/log";
import { createMetrics } from "@marginly/shared/metrics";
import { cachedPriceBook } from "@marginly/shared/prices";
import { clearLocalKeyCache } from "@marginly/shared/project-auth";
import type { IngestJob } from "@marginly/shared/queue";
import type { Hono } from "hono";
import { createCollector } from "../src/app";
import { processBatch } from "../../worker/src/pipeline";
import { addBudget, createTenant, resetCaches, testEnv, type Tenant, type TestEnv } from "../../../scripts/test-helpers";

let env: TestEnv;
let app: Hono<never>;
let jobs: IngestJob[];
let tenant: Tenant;
let queueDown = false;

const event = (over: Record<string, unknown> = {}) => ({ event_id: uuidv7(), ts: Date.now(), provider: "openai", model: "gpt-4o", tokens_in: 100, tokens_out: 10, user_id: "u1", ...over });
const post = (body: unknown, key = tenant.key, headers: Record<string, string> = {}) =>
  app.request("/v1/events", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

beforeAll(() => {
  env = testEnv();
  app = createCollector({
    database: env.app, redis: env.redis, prices: cachedPriceBook(env.app, 0), log: createLogger("test"), metrics: createMetrics("collector-test"),
    queue: {
      add: async (_name, data) => {
        if (queueDown) throw new Error("redis down");
        jobs.push(data);
        return undefined as never;
      },
    },
  }) as unknown as Hono<never>;
});
afterAll(() => env.close());
beforeEach(async () => {
  await resetCaches(env.redis);
  jobs = [];
  queueDown = false;
  tenant = await createTenant(env.system);
});

describe("POST /v1/events", () => {
  it("accepts a batch, strips unknown fields and enqueues one job for the key's project", async () => {
    const res = await post({ events: [event({ prompt: "SECRET", completion: "SECRET" }), event()] });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 2, rejected: [] });
    expect(res.headers.get("x-request-id")).toBeTruthy();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ workspaceId: tenant.workspaceId, projectId: tenant.projectId });
    expect(JSON.stringify(jobs)).not.toContain("SECRET");
  });

  it("accepts a bare array and a single event object", async () => {
    expect((await post([event()])).status).toBe(202);
    expect((await post(event())).status).toBe(202);
    expect(jobs).toHaveLength(2);
  });

  it("accepts the key via x-marginly-key as well", async () => {
    const res = await app.request("/v1/events", { method: "POST", headers: { "content-type": "application/json", "x-marginly-key": tenant.key }, body: JSON.stringify(event()) });
    expect(res.status).toBe(202);
  });

  it("rejects missing, malformed and unknown keys", async () => {
    const noKey = await app.request("/v1/events", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(noKey.status).toBe(401);
    expect((await post(event(), "not-a-marginly-key")).status).toBe(401);
    expect((await post(event(), "mk_live_" + "x".repeat(32))).status).toBe(401);
    expect(jobs).toHaveLength(0);
  });

  it("rejects revoked keys and suspended workspaces", async () => {
    await env.system.db.execute(sql`update project_keys set revoked_at = now() where key_hash = ${tenant.keyHash}`);
    expect((await post(event())).status).toBe(403);

    const other = await createTenant(env.system);
    await env.system.db.execute(sql`update workspaces set status = 'suspended' where id = ${other.workspaceId}`);
    clearLocalKeyCache();
    const res = await post(event(), other.key);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("key_disabled");
  });

  it("reports per-event validation errors and keeps the valid ones", async () => {
    const res = await post({ events: [event(), { event_id: "nope" }, event({ tokens_in: -1 }), event({ ts: Date.now() - 30 * 86_400_000 }), event({ ts: Date.now() + 2 * 3_600_000 })] });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { accepted: number; rejected: { index: number; reason: string }[] };
    expect(body.accepted).toBe(1);
    expect(body.rejected.map((r) => r.index)).toEqual([1, 2, 3, 4]);
    expect(body.rejected[2]!.reason).toMatch(/outside the accepted window/);
    expect(jobs[0]!.events).toHaveLength(1);
  });

  it("returns 400 when nothing is valid, for invalid JSON and for empty or oversized batches", async () => {
    expect((await post({ events: [{ nope: true }] })).status).toBe(400);
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ events: [] })).status).toBe(400);
    expect((await post({ events: Array.from({ length: 1001 }, () => event()) })).status).toBe(400);
    expect(jobs).toHaveLength(0);
  });

  it("caps the request body size", async () => {
    const res = await post({ events: [event({ tags: { pad: "x".repeat(200) } })], pad: "y".repeat(1_100_000) });
    expect(res.status).toBe(413);
  });

  it("enforces the per-project rate limit and tells the client when to retry", async () => {
    const limited = await createTenant(env.system, { rate: 5 });
    expect((await post({ events: Array.from({ length: 5 }, () => event()) }, limited.key)).status).toBe(202);
    const res = await post({ events: [event(), event()] }, limited.key);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("rate_limited");
    // another tenant is unaffected
    expect((await post(event())).status).toBe(202);
  });

  it("enforces the monthly free-tier quota per workspace", async () => {
    const small = await createTenant(env.system, { quota: 3 });
    expect((await post({ events: [event(), event(), event()] }, small.key)).status).toBe(202);
    const res = await post(event(), small.key);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
  });

  it("answers 503 (retryable) when the queue is unavailable, never 2xx", async () => {
    queueDown = true;
    const res = await post(event());
    expect(res.status).toBe(503);
  });

  it("exposes health, readiness and Prometheus metrics", async () => {
    expect((await app.request("/health")).status).toBe(200);
    expect(await (await app.request("/ready")).json()).toEqual({ ready: true });
    const metrics = await (await app.request("/metrics")).text();
    expect(metrics).toContain("marginly_http_request_duration_ms");
    expect(metrics).toContain("marginly_ingest_events_total");
  });
});

describe("GET /v1/budget-state", () => {
  const get = (key = tenant.key, headers: Record<string, string> = {}) => app.request("/v1/budget-state", { headers: { authorization: `Bearer ${key}`, ...headers } });

  it("requires a valid key", async () => {
    expect((await app.request("/v1/budget-state")).status).toBe(401);
  });

  it("returns a compact snapshot with an ETag, and 304 when unchanged", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", thresholdMicro: 1_000_000n, action: "hard", name: "cap" });
    await addBudget(env.system, tenant, { scope: "project", thresholdMicro: 9_000_000n, action: "soft", name: "soft is not published" });
    const res = await get();
    expect(res.status).toBe(200);
    const etag = res.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const snap = (await res.json()) as { v: number; budgets: { id: string; limit_micro: string }[]; usage: unknown[]; prices: Record<string, string[]> };
    expect(snap.v).toBe(1);
    expect(snap.budgets).toEqual([expect.objectContaining({ id: budgetId, limit_micro: "1000000", scope: "user", value: null, fail_mode: "open" })]);
    expect(snap.usage).toEqual([]);
    expect(snap.prices["openai/gpt-4o"]).toEqual(["2500000", "10000000", "1250000"]);

    const again = await get(tenant.key, { "if-none-match": etag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
  });

  it("publishes subjects past 50% of their limit after events are processed, and changes the ETag", async () => {
    await addBudget(env.system, tenant, { scope: "user", thresholdMicro: 1_000_000n, action: "hard" });
    const before = (await get()).headers.get("etag");
    // gpt-4o: 200k in = $0.50 (50% of the $1 cap); u2 spends far less.
    await post({ events: [event({ user_id: "u1", tokens_in: 200_000, tokens_out: 0 }), event({ user_id: "u2", tokens_in: 1_000, tokens_out: 0 })] });
    await processBatch(env.ctx, jobs[0]!);
    await env.redis.del(`bs:${tenant.projectId}`); // skip the 3s snapshot cache
    const res = await get();
    const snap = (await res.json()) as { usage: Record<string, unknown>[] };
    expect(snap.usage).toEqual([expect.objectContaining({ dimension: "user", value: "u1", spent_micro: "500000", limit_micro: "1000000", enforce: true })]);
    expect(res.headers.get("etag")).not.toBe(before);
  });

  it("never leaks another project's budgets or usage", async () => {
    const other = await createTenant(env.system);
    await addBudget(env.system, other, { scope: "user", thresholdMicro: 5n, action: "hard", name: "OTHER TENANT BUDGET" });
    const mine = await (await get()).text();
    expect(mine).not.toContain("OTHER TENANT BUDGET");
    expect(await (await get(other.key)).text()).toContain("OTHER TENANT BUDGET");
  });
});
