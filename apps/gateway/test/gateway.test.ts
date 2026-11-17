/**
 * Gateway against a fake provider over real HTTP: forwarding, key handling, streaming
 * passthrough, usage capture for all three providers, and strict reserve-then-settle caps.
 */
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { encryptSecret, LocalKms, newWrappedDek } from "@marginly/shared/crypto";
import { sql } from "@marginly/shared/db/client";
import { createLogger } from "@marginly/shared/log";
import { createMetrics } from "@marginly/shared/metrics";
import { clearLocalKeyCache } from "@marginly/shared/project-auth";
import { clearLocalConfigCache } from "@marginly/shared/project-config";
import type { IngestJob } from "@marginly/shared/queue";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processBatch } from "../../worker/src/pipeline";
import { addBudget, createTenant, rollupTotal, sleep, testEnv, type Tenant, type TestEnv } from "../../../scripts/test-helpers";
import { createGateway } from "../src/app";

let env: TestEnv;
let tenant: Tenant;
let upstreamServer: ServerType;
let gatewayServer: ServerType;
let gw: string;
const kms = new LocalKms(process.env.KMS_MASTER_KEY!);
let jobs: IngestJob[] = [];
/** Jobs for this test's tenant only: usage from an earlier test can still be landing (it is recorded after the response). */
const mine = () => jobs.filter((j) => j.projectId === tenant.projectId);

interface Seen { path: string; headers: Record<string, string>; body: Record<string, unknown> | null }
let seen: Seen[] = [];
let upstreamDelayMs = 0;

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

function fakeProvider(): Hono {
  const app = new Hono();
  app.post("*", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    seen.push({ path: c.req.path + (new URL(c.req.url).search), headers: c.req.header(), body });
    if (upstreamDelayMs) await sleep(upstreamDelayMs);
    if (body?.model === "explode" || c.req.header("x-test-fail")) return c.json({ error: { message: "boom" } }, 500);
    const path = c.req.path;
    if (path === "/v1/chat/completions") {
      if (body?.stream) {
        const chunks: unknown[] = [{ model: "gpt-4o-2024-08-06", choices: [{ delta: { content: "Hel" } }] }, { model: "gpt-4o-2024-08-06", choices: [{ delta: { content: "lo" } }] }];
        if ((body.stream_options as { include_usage?: boolean } | undefined)?.include_usage)
          chunks.push({ model: "gpt-4o-2024-08-06", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } } });
        return c.body(`${sse(chunks)}data: [DONE]\n\n`, 200, { "content-type": "text/event-stream" });
      }
      return c.json({ model: "gpt-4o-2024-08-06", choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 400_000, completion_tokens: 0 } });
    }
    if (path === "/v1/messages") {
      return c.body(sse([
        { type: "message_start", message: { model: "claude-haiku-4-5-20251001", usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 } } },
        { type: "content_block_delta", delta: { text: "hi" } },
        { type: "message_delta", usage: { output_tokens: 300 } },
        { type: "message_stop" },
      ]), 200, { "content-type": "text/event-stream" });
    }
    if (path.startsWith("/v1beta/models/")) {
      return c.json({ modelVersion: "gemini-2.5-flash", candidates: [], usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 100, thoughtsTokenCount: 50 } });
    }
    return c.json({ error: "unknown" }, 404);
  });
  return app;
}

const listen = (fetchFn: Hono["fetch"]) =>
  new Promise<{ server: ServerType; url: string }>((resolve) => {
    const server = serve({ fetch: fetchFn, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => resolve({ server, url: `http://127.0.0.1:${info.port}` }));
  });

async function saveProviderKey(t: Tenant, provider: string, key: string, wrapped: string) {
  await env.system.db.execute(sql`insert into provider_connections (workspace_id, project_id, provider, encrypted_key, key_hint)
    values (${t.workspaceId}, ${t.projectId}, ${provider}, ${await encryptSecret(kms, wrapped, key)}, ${key.slice(-4)})`);
}

const openai = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  fetch(`${gw}/openai/v1/chat/completions`, {
    method: "POST", body: JSON.stringify(body),
    headers: { authorization: `Bearer ${tenant.key}`, "content-type": "application/json", "x-marginly-user": "u1", "x-marginly-feature": "chat", ...headers },
  });

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error("condition not met in time");
}

beforeAll(async () => {
  env = testEnv();
  const up = await listen(fakeProvider().fetch);
  upstreamServer = up.server;
  const app = createGateway({
    database: env.app, redis: env.redis, queue: { add: async (_n: string, job: IngestJob) => void jobs.push(job) } as never,
    prices: env.ctx.prices, kms, log: createLogger("gateway-test"), metrics: createMetrics(`gw-${Math.random()}`),
    upstreams: { openai: up.url, anthropic: up.url, gemini: up.url },
  });
  const g = await listen(app.fetch);
  gatewayServer = g.server;
  gw = g.url;
});
afterAll(async () => {
  upstreamServer.close();
  gatewayServer.close();
  await env.close();
});
beforeEach(async () => {
  clearLocalKeyCache();
  clearLocalConfigCache();
  jobs = [];
  seen = [];
  upstreamDelayMs = 0;
  tenant = await createTenant(env.system);
  const wrapped = await newWrappedDek(kms); // one data key per workspace
  await env.system.db.execute(sql`update workspaces set wrapped_dek = ${wrapped} where id = ${tenant.workspaceId}`);
  for (const p of ["openai", "anthropic", "gemini"]) await saveProviderKey(tenant, p, `sk-${p}-secret-1234`, wrapped);
});

describe("gateway forwarding", () => {
  it("swaps in the provider key, strips Marginly headers, and records the call through the pipeline", async () => {
    const res = await openai({ model: "gpt-4o", max_tokens: 50, messages: [{ role: "user", content: "hi" }] }, { "x-marginly-org": "acme" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ choices: [{ message: { content: "ok" } }] });
    expect(res.headers.get("x-marginly-request-id")).toBeTruthy();

    const s = seen[0]!;
    expect(s.headers.authorization).toBe("Bearer sk-openai-secret-1234");
    expect(Object.keys(s.headers).filter((h) => h.startsWith("x-marginly"))).toEqual([]);
    expect(JSON.stringify(s.headers)).not.toContain(tenant.key);

    await until(() => mine().length === 1);
    const e = mine()[0]!.events[0]!;
    expect(e).toMatchObject({ provider: "openai", model: "gpt-4o-2024-08-06", tokens_in: 400_000, tokens_out: 0, status: "ok", user_id: "u1", org_id: "acme", feature: "chat" });
    await processBatch(env.ctx, mine()[0]!);
    expect((await rollupTotal(env.system, tenant.projectId)).cost).toBe(1_000_000n); // 400k gpt-4o input tokens = $1.00
  });

  it("streams OpenAI chunks through untouched and asks for usage on the stream", async () => {
    const res = await openai({ model: "gpt-4o", stream: true, messages: [] });
    const text = await res.text();
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain('"content":"Hel"');
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
    expect(seen[0]!.body!.stream_options).toEqual({ include_usage: true });
    await until(() => mine().length === 1);
    expect(mine()[0]!.events[0]).toMatchObject({ tokens_in: 1000, tokens_out: 200, tokens_cached: 400, status: "ok" });
  });

  it("reads Anthropic stream usage (cache reads count as input) via x-api-key", async () => {
    const res = await fetch(`${gw}/anthropic/v1/messages`, {
      method: "POST", body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 500, stream: true, messages: [] }),
      headers: { "x-api-key": tenant.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(seen[0]!.headers["x-api-key"]).toBe("sk-anthropic-secret-1234");
    expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    await until(() => mine().length === 1);
    expect(mine()[0]!.events[0]).toMatchObject({ model: "claude-haiku-4-5-20251001", tokens_in: 1000, tokens_out: 300, tokens_cached: 900 });
  });

  it("accepts the Gemini ?key= form and never forwards the Marginly key", async () => {
    const res = await fetch(`${gw}/gemini/v1beta/models/gemini-2.5-flash:generateContent?key=${tenant.key}&alt=json`, {
      method: "POST", body: JSON.stringify({ contents: [], generationConfig: { maxOutputTokens: 100 } }), headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(seen[0]!.path).toBe("/v1beta/models/gemini-2.5-flash:generateContent?alt=json");
    expect(seen[0]!.headers["x-goog-api-key"]).toBe("sk-gemini-secret-1234");
    await until(() => mine().length === 1);
    expect(mine()[0]!.events[0]).toMatchObject({ model: "gemini-2.5-flash", tokens_in: 2000, tokens_out: 150 });
  });

  it("rejects unknown keys and projects without a provider key", async () => {
    expect((await fetch(`${gw}/openai/v1/chat/completions`, { method: "POST", headers: { authorization: "Bearer sk-real-openai-key" } })).status).toBe(401);
    await env.system.db.execute(sql`delete from provider_connections where project_id = ${tenant.projectId} and provider = 'openai'`);
    const res = await openai({ model: "gpt-4o" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "provider_key_missing" } });
    expect(seen).toHaveLength(0);
  });

  it("passes upstream errors through and records them as errors at zero cost", async () => {
    const res = await openai({ model: "explode" });
    expect(res.status).toBe(500);
    await until(() => mine().length === 1);
    expect(mine()[0]!.events[0]).toMatchObject({ status: "error", tokens_in: 0 });
  });
});

describe("gateway hard caps (reserve then settle)", () => {
  it("refuses with 429 BudgetExceeded before calling the provider when the worst case does not fit", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", thresholdMicro: 500_000n, action: "hard", name: "$0.50/day" });
    // gpt-4o output is $10/M: 100k max tokens = $1 worst case > $0.50.
    const res = await openai({ model: "gpt-4o", max_tokens: 100_000, messages: [] });
    expect(res.status).toBe(429);
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await res.json()).toMatchObject({ error: { type: "budget_exceeded", budget_id: budgetId, dimension: "user", value: "u1", limit_micro_usd: "500000" } });
    expect(seen).toHaveLength(0);

    // A small request fits, and another user is unaffected by u1's budget.
    expect((await openai({ model: "gpt-4o", max_tokens: 10, messages: [] })).status).toBe(200);
    expect((await openai({ model: "gpt-4o", max_tokens: 10, messages: [] }, { "x-marginly-user": "u2" })).status).toBe(200);
  });

  it("refuses blocked tags", async () => {
    await env.system.db.execute(sql`insert into budget_overrides (workspace_id, project_id, dimension, value, kind, reason)
      values (${tenant.workspaceId}, ${tenant.projectId}, 'user', 'u1', 'block', 'abuse')`);
    clearLocalConfigCache();
    const res = await openai({ model: "gpt-4o", max_tokens: 10 });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: "blocked", value: "u1" } });
  });

  it("parallel requests never exceed the limit: in-flight reservations count", async () => {
    // Each call reserves ~$0.01 (1000 output tokens of gpt-4o) plus a little input. Limit $0.05.
    await addBudget(env.system, tenant, { scope: "user", thresholdMicro: 50_000n, action: "hard" });
    upstreamDelayMs = 200;
    const results = await Promise.all(Array.from({ length: 20 }, () => openai({ model: "gpt-4o", max_tokens: 1000, messages: [] })));
    const passed = results.filter((r) => r.status === 200).length;
    expect(passed).toBeGreaterThan(0);
    expect(passed).toBeLessThanOrEqual(4); // 5 x ($0.01 + input estimate) > $0.05
    expect(seen.length).toBe(passed);
    expect(results.filter((r) => r.status === 429).length).toBe(20 - passed);
  });

  it("releases the reservation when the provider call fails", async () => {
    await addBudget(env.system, tenant, { scope: "user", thresholdMicro: 1_100_000n, action: "hard" });
    // ~$1 worst case reserved, then released because the call failed; otherwise the next $1 would not fit under $1.10.
    expect((await openai({ model: "gpt-4o", max_tokens: 100_000, messages: [] }, { "x-test-fail": "1" })).status).toBe(500);
    await until(() => mine().length === 1);
    expect((await openai({ model: "gpt-4o", max_tokens: 100_000, messages: [] })).status).toBe(200); // settles to $1 (400k input)
    await until(() => mine().length === 2);
    // The settled $1 is still held while the event travels the pipeline, so a second $1 worst case does not fit.
    expect((await openai({ model: "gpt-4o", max_tokens: 100_000, messages: [] })).status).toBe(429);
  });
});
