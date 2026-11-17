/**
 * Chaos + SDK end-to-end tests over real HTTP: the real SDK talks to a real collector, which
 * feeds a real BullMQ queue drained by the real worker pipeline.
 *
 * Each dependency is taken away in turn (collector, Redis, Postgres). In every case the
 * customer's LLM call must still succeed (fail-open), no event may be lost or double-counted,
 * and budget counters must match Postgres after recovery.
 *
 * Redis is a dedicated throwaway server so it can be stopped and restarted. "Postgres stopped"
 * is simulated by pointing the services at a port where nothing listens, which is what a
 * stopped server looks like to a client.
 */
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Worker } from "bullmq";
import { RedisMemoryServer } from "redis-memory-server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@marginly/shared/db/client";
import { createLogger } from "@marginly/shared/log";
import { createMetrics } from "@marginly/shared/metrics";
import { cachedPriceBook } from "@marginly/shared/prices";
import { clearLocalKeyCache } from "@marginly/shared/project-auth";
import { clearLocalConfigCache } from "@marginly/shared/project-config";
import { INGEST_QUEUE, ingestQueue, type IngestJob } from "@marginly/shared/queue";
import { createQueueConnection, createRedis, keys, type Redis } from "@marginly/shared/redis";
import { BudgetExceeded, Marginly } from "../../../packages/sdk-js/src/index";
import type { WorkerContext } from "../../worker/src/context";
import { reconcileCounters } from "../../worker/src/jobs/reconcile";
import { processBatch } from "../../worker/src/pipeline";
import { createCollector } from "../src/app";
import { addBudget, createTenant, rollupTotal, sleep, testEnv, type Tenant, type TestEnv } from "../../../scripts/test-helpers";

let env: TestEnv;
let redisServer: RedisMemoryServer;
let redisUrl: string;
let tenant: Tenant;

// Everything a test starts is tracked here and torn down afterwards.
let cleanup: (() => Promise<unknown>)[] = [];
const later = (fn: () => Promise<unknown>) => void cleanup.push(fn);

/** A Database whose connections are refused, i.e. what clients see when Postgres is stopped. */
const deadDatabase = (): Database => createDatabase("postgres://marginly_app:x@127.0.0.1:1/none");

/** Lets a test swap the database underneath a running service ("stop" and "recover" Postgres). */
function switchable(initial: Database): { db: Database; use(next: Database): void } {
  let current = initial;
  const db = new Proxy({} as Database, { get: (_t, prop) => Reflect.get(current, prop) });
  return { db, use: (next) => void (current = next) };
}

async function startRedis(): Promise<void> {
  // Restart the same instance: it reuses its previous port. A new instance asking for that port
  // gets a different one, because get-port keeps recently handed-out ports locked.
  if (redisServer) await redisServer.start();
  else redisServer = new RedisMemoryServer();
  const redisPort = await redisServer.getPort();
  redisUrl = `redis://127.0.0.1:${redisPort}`;
}

interface Stack {
  url: string;
  port: number;
  redis: Redis;
  ctx: WorkerContext;
  stopCollector(): Promise<void>;
  startCollector(): Promise<void>;
}

async function startStack(opts: { collectorDb?: Database; workerDb?: Database; port?: number; startCollector?: boolean } = {}): Promise<Stack> {
  const redis = createRedis(redisUrl);
  const queueConn = createRedis(redisUrl);
  const queue = ingestQueue(queueConn);
  queue.on("error", () => undefined);
  const collectorDb = opts.collectorDb ?? env.app;
  const app = createCollector({
    database: collectorDb, redis, queue, prices: cachedPriceBook(env.app, 0), log: createLogger("chaos"), metrics: createMetrics(`chaos-${Math.random()}`),
  });
  const ctx: WorkerContext = { ...env.ctx, app: opts.workerDb ?? env.app, redis, metrics: createMetrics(`chaos-w-${Math.random()}`) };
  const workerConn = createQueueConnection(redisUrl);
  const worker = new Worker<IngestJob>(INGEST_QUEUE, (job) => processBatch(ctx, job.data), { connection: workerConn, concurrency: 4 });
  worker.on("error", () => undefined);

  let server: ServerType | null = null;
  let port = opts.port ?? 0;
  const startCollector = () =>
    new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info: AddressInfo) => {
        port = info.port;
        resolve();
      });
    });
  const stopCollector = () =>
    new Promise<void>((resolve) => {
      if (!server) return resolve();
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      server.close(() => resolve());
      server = null;
    });
  if (opts.startCollector !== false) await startCollector();
  else {
    // Reserve a port number without listening on it.
    await startCollector();
    await stopCollector();
  }

  later(async () => {
    await stopCollector();
    await worker.close(true).catch(() => undefined);
    await queue.close().catch(() => undefined);
    for (const c of [redis, queueConn, workerConn]) c.disconnect();
  });
  const stack = { url: "", port, redis, ctx, stopCollector, startCollector };
  Object.defineProperty(stack, "url", { get: () => `http://127.0.0.1:${port}` });
  Object.defineProperty(stack, "port", { get: () => port });
  return stack;
}

function sdkFor(stack: Stack, over: Partial<ConstructorParameters<typeof Marginly>[0]> = {}): Marginly {
  const m = new Marginly({ apiKey: tenant.key, endpoint: stack.url, flushIntervalMs: 50, budgetPollMs: 60_000, ...over });
  later(() => m.shutdown());
  return m;
}

/** A stand-in for the customer's OpenAI client. gpt-4o: 400k input tokens = exactly $1.00. */
function fakeOpenAI(promptTokens = 400_000) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    chat: {
      completions: {
        create: async (_params: { model: string }) => {
          calls++;
          return { model: "gpt-4o", usage: { prompt_tokens: promptTokens, completion_tokens: 0 }, choices: [{ message: { content: "ok" } }] };
        },
      },
    },
  };
}

async function until(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error("condition not met in time");
}

const requests = async () => (await rollupTotal(env.system, tenant.projectId)).requests;

beforeAll(async () => {
  env = testEnv();
  await startRedis();
});
afterAll(async () => {
  await redisServer.stop();
  await env.close();
});
beforeEach(async () => {
  clearLocalKeyCache();
  clearLocalConfigCache();
  tenant = await createTenant(env.system);
});
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn().catch(() => undefined);
  cleanup = [];
});

describe("SDK end to end (real HTTP, real queue, real worker)", () => {
  it("tracks wrapped calls and enforces a hard cap once the budget is spent", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 3_000_000n, action: "hard", name: "$3/day hard cap" });
    const stack = await startStack();
    const marginly = sdkFor(stack);
    const provider = fakeOpenAI();
    const openai = marginly.wrapOpenAI(provider);
    await marginly.syncBudgetState();
    const call = (userId: string) => marginly.withContext({ userId, feature: "chat" }, () => openai.chat.completions.create({ model: "gpt-4o" }));

    await call("heavy");
    await call("heavy");
    await marginly.flush();
    await until(async () => (await requests()) === 2n);
    expect(await stack.redis.hget(keys.counter(budgetId, "day", new Date()), "heavy")).toBe("2000000");

    // Third dollar reaches the cap. The server-side state says $2; the SDK adds its own unsynced $1.
    await call("heavy");
    expect(() => marginly.withContext({ userId: "heavy" }, () => marginly.checkBudget())).toThrow(BudgetExceeded);

    // After the pipeline catches up and the SDK syncs, the server state alone blocks the user.
    await marginly.flush();
    await until(async () => (await requests()) === 3n);
    await stack.redis.del(keys.budgetState(tenant.projectId));
    await marginly.syncBudgetState();
    const before = provider.calls;
    let error: unknown;
    try {
      await call("heavy");
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(BudgetExceeded);
    expect(error).toMatchObject({ reason: "budget_exceeded", budgetId, dimension: "user", value: "heavy", limitMicroUsd: 3_000_000n });
    expect((error as BudgetExceeded).resetAt!.getTime()).toBeGreaterThan(Date.now());
    expect(provider.calls).toBe(before); // the provider was never called

    // Other users are unaffected.
    await expect(call("light")).resolves.toMatchObject({ model: "gpt-4o" });
  });

  it("parallel SDK processes overshoot a hard cap by at most (spend per staleness window) x processes", async () => {
    // Five SDK instances stand in for five app processes, all spending on one user as fast as they can.
    const PROCESSES = 5;
    const LIMIT = 10_000_000n; // $10/day
    const COST = 10_000n; // each call: 4,000 gpt-4o input tokens = $0.01
    const CALL_EVERY_MS = 20; // ~50 calls/s per process
    const POLL_MS = 500;
    const STATE_CACHE_MS = 3_000; // the collector caches the budget-state snapshot for 3 s
    await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: LIMIT, action: "hard" });
    const stack = await startStack();
    const fleet = Array.from({ length: PROCESSES }, () => {
      const marginly = sdkFor(stack, { budgetPollMs: POLL_MS });
      const provider = fakeOpenAI(4_000);
      return { marginly, provider, openai: marginly.wrapOpenAI(provider) };
    });
    await Promise.all(fleet.map((p) => p.marginly.syncBudgetState()));

    const started = Date.now();
    await Promise.all(fleet.map(async ({ marginly, openai }) => {
      while (Date.now() - started < 30_000) {
        try {
          await marginly.withContext({ userId: "hot" }, () => openai.chat.completions.create({ model: "gpt-4o" }));
        } catch (err) {
          if (err instanceof BudgetExceeded) return;
          throw err;
        }
        await sleep(CALL_EVERY_MS);
      }
      throw new Error("never blocked");
    }));

    const calls = fleet.reduce((a, p) => a + p.provider.calls, 0);
    await Promise.all(fleet.map((p) => p.marginly.flush()));
    await until(async () => (await requests()) === BigInt(calls), 30_000);
    const spent = (await rollupTotal(env.system, tenant.projectId)).cost;
    expect(spent).toBe(BigInt(calls) * COST);

    // Each process can spend unseen for one staleness window: poll interval + snapshot cache + 1 s for flush and pipeline.
    const perProcessPerSecond = (1000n / BigInt(CALL_EVERY_MS)) * COST;
    const stalenessMs = BigInt(POLL_MS + STATE_CACHE_MS + 1_000);
    const bound = LIMIT + BigInt(PROCESSES) * ((perProcessPerSecond * stalenessMs) / 1000n);
    expect(spent).toBeGreaterThanOrEqual(LIMIT); // the cap was actually reached
    expect(spent).toBeLessThanOrEqual(bound); // $10 + 5 x $2.25 = $21.25
    expect(spent).toBeLessThan(LIMIT * BigInt(PROCESSES)); // far below "every process spends the whole limit alone"
    console.log("SDK overshoot: spent", Number(spent) / 1e6, "USD against a", Number(LIMIT) / 1e6, "USD cap; bound", Number(bound) / 1e6);
  }, 60_000);

  it("adds less than 5 ms p95 to the wrapped call", async () => {
    const stack = await startStack();
    const marginly = sdkFor(stack);
    await addBudget(env.system, tenant, { scope: "user", thresholdMicro: 1_000_000_000n, action: "hard" });
    await marginly.syncBudgetState();
    const bare = fakeOpenAI();
    const wrapped = marginly.wrapOpenAI(fakeOpenAI());
    const time = async (fn: () => Promise<unknown>) => {
      const t = performance.now();
      await fn();
      return performance.now() - t;
    };
    const samples: number[] = [];
    for (let i = 0; i < 500; i++) {
      const base = await time(() => bare.chat.completions.create({ model: "gpt-4o" }));
      const withSdk = await time(() => marginly.withContext({ userId: `u${i % 20}` }, () => wrapped.chat.completions.create({ model: "gpt-4o" })));
      samples.push(withSdk - base);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    expect(p95).toBeLessThan(5);
  });
});

describe("chaos: the SDK fails open and nothing is lost", () => {
  it("collector stopped: calls succeed, events are buffered and delivered exactly once on recovery", async () => {
    const stack = await startStack({ startCollector: false });
    const errors: Error[] = [];
    const marginly = sdkFor(stack, { onError: (e) => errors.push(e) });
    const provider = fakeOpenAI();
    const openai = marginly.wrapOpenAI(provider);

    for (let i = 0; i < 5; i++) {
      const res = await marginly.withContext({ userId: "u1" }, () => openai.chat.completions.create({ model: "gpt-4o" }));
      expect(res.choices[0]!.message.content).toBe("ok");
    }
    await marginly.flush();
    await marginly.flush();
    await marginly.flush(); // enough failures to open the circuit breaker
    expect(provider.calls).toBe(5);
    expect(errors.length).toBeGreaterThan(0);
    expect(await requests()).toBe(0n);
    // Budget state is unreachable too: enforcement fails open.
    await marginly.syncBudgetState();
    expect(() => marginly.withContext({ userId: "u1" }, () => marginly.checkBudget())).not.toThrow();

    await stack.startCollector();
    await marginly.shutdown(); // flushes; the breaker is reset by an explicit shutdown
    await until(async () => (await requests()) === 5n);
    expect((await rollupTotal(env.system, tenant.projectId)).cost).toBe(5_000_000n);
    expect(marginly.droppedEvents).toBe(0);
  });

  it("Redis stopped: calls succeed, the collector answers 503, and counters are rebuilt after Redis returns empty", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 100_000_000n, action: "hard" });
    const stack = await startStack();
    const marginly = sdkFor(stack);
    const provider = fakeOpenAI();
    const openai = marginly.wrapOpenAI(provider);
    const call = () => marginly.withContext({ userId: "u1" }, () => openai.chat.completions.create({ model: "gpt-4o" }));

    await call();
    await marginly.flush();
    await until(async () => (await requests()) === 1n);
    await marginly.syncBudgetState();

    await redisServer.stop(); // ---- Redis goes away (and loses everything: it is in-memory)
    clearLocalKeyCache(); // force the collector to authenticate without its Redis cache
    const direct = await fetch(`${stack.url}/v1/events`, {
      method: "POST", headers: { authorization: `Bearer ${tenant.key}`, "content-type": "application/json" },
      body: JSON.stringify({ events: [{ event_id: crypto.randomUUID(), ts: Date.now(), provider: "openai", model: "gpt-4o" }] }),
    });
    expect(direct.status).toBe(503); // retryable: never a false "accepted"
    expect((await fetch(`${stack.url}/v1/budget-state`, { headers: { authorization: `Bearer ${tenant.key}` } })).status).toBe(503);
    expect((await fetch(`${stack.url}/ready`)).status).toBe(503);
    expect((await fetch(`${stack.url}/health`)).status).toBe(200);

    for (let i = 0; i < 3; i++) await expect(call()).resolves.toMatchObject({ model: "gpt-4o" });
    await marginly.flush();
    expect(provider.calls).toBe(4);
    expect(await requests()).toBe(1n);

    await startRedis(); // ---- Redis is back, empty
    await until(async () => (await stack.redis.ping().catch(() => "")) === "PONG");
    await marginly.shutdown();
    await until(async () => (await requests()) === 4n);
    expect((await rollupTotal(env.system, tenant.projectId)).cost).toBe(4_000_000n);

    // The counter only has what was processed after the restart; reconciliation restores the rest from Postgres.
    const key = keys.counter(budgetId, "day", new Date());
    expect(await stack.redis.hget(key, "u1")).toBe("3000000");
    clearLocalConfigCache();
    await reconcileCounters(stack.ctx);
    expect(await stack.redis.hget(key, "u1")).toBe("4000000");
  }, 60_000);

  it("Postgres stopped: the collector keeps accepting (cached key), the worker retries, and totals are exact after recovery", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 100_000_000n });
    const collectorDb = switchable(env.app);
    const workerDb = switchable(env.app);
    const stack = await startStack({ collectorDb: collectorDb.db, workerDb: workerDb.db });
    const marginly = sdkFor(stack);
    const provider = fakeOpenAI();
    const openai = marginly.wrapOpenAI(provider);
    const call = () => marginly.withContext({ userId: "u1" }, () => openai.chat.completions.create({ model: "gpt-4o" }));

    await call();
    await marginly.flush();
    await until(async () => (await requests()) === 1n); // key is now cached in Redis

    const dead = deadDatabase();
    later(() => dead.close());
    collectorDb.use(dead); // ---- Postgres goes away for both services
    workerDb.use(dead);
    clearLocalKeyCache();
    clearLocalConfigCache();

    for (let i = 0; i < 4; i++) await expect(call()).resolves.toMatchObject({ model: "gpt-4o" });
    await marginly.flush();
    expect(provider.calls).toBe(5);
    expect(marginly.droppedEvents).toBe(0);
    await sleep(1_500); // the worker tries, fails, and schedules a retry with backoff
    expect(await requests()).toBe(1n);
    expect((await fetch(`${stack.url}/ready`)).status).toBe(503);

    collectorDb.use(env.app); // ---- Postgres is back
    workerDb.use(env.app);
    await until(async () => (await requests()) === 5n, 30_000);
    const total = await rollupTotal(env.system, tenant.projectId);
    expect(total.cost).toBe(5_000_000n); // exactly once, despite the retries
    await until(async () => (await stack.redis.hget(keys.counter(budgetId, "day", new Date()), "u1")) === "5000000");
    const result = await reconcileCounters(stack.ctx);
    expect(await stack.redis.hget(keys.counter(budgetId, "day", new Date()), "u1")).toBe("5000000");
    expect(result.budgets).toBeGreaterThan(0);
  }, 60_000);

  it("a fail-closed budget blocks when its state cannot be refreshed; fail-open budgets do not", async () => {
    await addBudget(env.system, tenant, { scope: "user", scopeValue: "strict", thresholdMicro: 100_000_000n, action: "hard", failMode: "closed", name: "strict" });
    await addBudget(env.system, tenant, { scope: "user", scopeValue: "relaxed", thresholdMicro: 100_000_000n, action: "hard", failMode: "open", name: "relaxed" });
    const stack = await startStack();
    let now = Date.now();
    const realNow = Date.now;
    const marginly = sdkFor(stack);
    await marginly.syncBudgetState();
    const check = (userId: string) => marginly.withContext({ userId }, () => marginly.checkBudget());
    expect(() => check("strict")).not.toThrow();

    await stack.stopCollector();
    Date.now = () => now;
    try {
      now += 5 * 60_000; // well past three poll intervals with no successful sync
      await marginly.syncBudgetState();
      expect(() => check("relaxed")).not.toThrow();
      expect(() => check("strict")).toThrow(BudgetExceeded);
      try {
        check("strict");
      } catch (err) {
        expect(err).toMatchObject({ reason: "state_unavailable", budgetName: "strict" });
      }
    } finally {
      Date.now = realNow;
    }
  });
});
