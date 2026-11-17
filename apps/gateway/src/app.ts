import { randomUUID } from "node:crypto";
import { computeCostMicro, type Provider, type UsageEvent } from "@marginly/shared";
import { applicableHardBudgets, reserve, settle, type Reservation } from "@marginly/shared/counters";
import { decryptSecret, type Kms } from "@marginly/shared/crypto";
import { rows, sql, type Database } from "@marginly/shared/db/client";
import type { Logger } from "@marginly/shared/log";
import type { Metrics } from "@marginly/shared/metrics";
import type { CachedPriceBook } from "@marginly/shared/prices";
import { authenticateProjectKey, extractProjectKey, type ProjectAuth } from "@marginly/shared/project-auth";
import { getProjectConfig, noPlans, resolvePlans, type EntityRef } from "@marginly/shared/project-config";
import type { IngestJob } from "@marginly/shared/queue";
import type { Redis } from "@marginly/shared/redis";
import type { Queue } from "bullmq";
import { Hono, type Context } from "hono";
import { foldUsage, sseFolder, type Usage } from "./usage";

export interface GatewayDeps {
  database: Database;
  redis: Redis;
  queue: Pick<Queue<IngestJob>, "add">;
  prices: CachedPriceBook;
  kms: Kms;
  log: Logger;
  metrics: Metrics;
  /** Upstream base URLs; overridable for tests. */
  upstreams?: Partial<Record<Provider, string>>;
  fetch?: typeof fetch;
}

const UPSTREAMS: Record<Provider, string> = {
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
};

/** Reserved output when the request sets no limit. ponytail: one global number, per-model max output table if over-reservation bites. */
const DEFAULT_MAX_OUTPUT = Number(process.env.GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS ?? 16_384);
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const KEY_CACHE_MS = 15_000;

// Never forwarded upstream: our auth, our tags, and hop-by-hop / length headers we recompute.
const DROP_REQUEST = new Set(["host", "authorization", "x-api-key", "x-goog-api-key", "x-marginly-key", "content-length", "connection", "accept-encoding", "keep-alive", "transfer-encoding"]);
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

const fail = (c: Context, status: 400 | 401 | 403 | 404 | 413 | 502 | 503, code: string, message: string) =>
  c.json({ error: { type: code, code, message } }, status, { "x-should-retry": status >= 500 ? "true" : "false" });

/**
 * Provider-compatible proxy. Point an OpenAI / Anthropic / Gemini client at
 * `<gateway>/<provider>` with the Marginly project key as its API key. Each call is checked
 * against hard budgets with an atomic reservation of its worst-case cost, forwarded with the
 * stored provider key, streamed back untouched, then settled at its real cost and recorded
 * through the normal ingest pipeline.
 */
export function createGateway(deps: GatewayDeps): Hono {
  const { database, redis, queue, log, metrics } = deps;
  const doFetch = deps.fetch ?? fetch;
  const upstreams = { ...UPSTREAMS, ...deps.upstreams };
  const providerKeys = new Map<string, { at: number; key: string | null }>();
  const app = new Hono();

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

  /** Decrypted provider key for a project, cached in process memory only (never in Redis, never logged). */
  async function providerKey(auth: ProjectAuth, provider: Provider): Promise<string | null> {
    const k = `${auth.projectId}:${provider}`;
    const hit = providerKeys.get(k);
    if (hit && Date.now() - hit.at < KEY_CACHE_MS) return hit.key;
    const [row] = await database.withWorkspace(auth.workspaceId, (tx) =>
      rows<{ encrypted_key: string; wrapped_dek: string | null }>(
        tx,
        sql`select pc.encrypted_key, w.wrapped_dek from provider_connections pc join workspaces w on w.id = pc.workspace_id
             where pc.project_id = ${auth.projectId} and pc.provider = ${provider}`,
      ),
    );
    const key = row?.wrapped_dek ? await decryptSecret(deps.kms, row.wrapped_dek, row.encrypted_key) : null;
    providerKeys.set(k, { at: Date.now(), key });
    return key;
  }

  app.all("/:provider{openai|anthropic|gemini}/*", async (c) => {
    const started = performance.now();
    const provider = c.req.param("provider") as Provider;
    const url = new URL(c.req.url);
    const upstreamPath = url.pathname.slice(provider.length + 1);
    url.searchParams.delete("key");

    const projectKey = extractProjectKey({ get: (h) => c.req.header(h) }, new URL(c.req.url));
    if (!projectKey) return fail(c, 401, "unauthenticated", "Use your Marginly project key (mk_...) as the API key");
    let auth: ProjectAuth | null;
    try {
      auth = await authenticateProjectKey(database, redis, projectKey);
    } catch (err) {
      log.error("key lookup failed", { err });
      return fail(c, 503, "unavailable", "Marginly is temporarily unavailable");
    }
    if (!auth) return fail(c, 401, "unauthenticated", "Unknown project key");
    if (!auth.usable) return fail(c, 403, "key_disabled", "This key is revoked or its workspace is suspended");

    let upstreamKey: string | null;
    try {
      upstreamKey = await providerKey(auth, provider);
    } catch (err) {
      log.error("provider key lookup failed", { project_id: auth.projectId, provider, err: (err as Error).message });
      return fail(c, 503, "unavailable", "Marginly is temporarily unavailable");
    }
    if (!upstreamKey) return fail(c, 400, "provider_key_missing", `No ${provider} API key is saved for this project (Connections page)`);

    // ---- request body: model, streaming, worst-case output
    let raw = c.req.method === "GET" || c.req.method === "HEAD" ? null : new Uint8Array(await c.req.arrayBuffer());
    if (raw && raw.byteLength > MAX_REQUEST_BYTES) return fail(c, 413, "payload_too_large", "Request body is too large");
    let body: Record<string, unknown> | null = null;
    if (raw?.byteLength && (c.req.header("content-type") ?? "").includes("json")) {
      try {
        body = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
      } catch {
        body = null; // forwarded as-is; the provider answers with its own error
      }
    }
    const gen = (body?.generationConfig ?? {}) as Record<string, unknown>;
    const requestModel = provider === "gemini"
      ? (/models\/([^/:]+)/.exec(upstreamPath)?.[1] ?? "unknown")
      : String(body?.model ?? "unknown");
    const maxOut = Number(body?.max_completion_tokens ?? body?.max_tokens ?? body?.max_output_tokens ?? gen.maxOutputTokens ?? DEFAULT_MAX_OUTPUT);
    // OpenAI only reports usage on a stream when asked to.
    if (provider === "openai" && body?.stream === true && upstreamPath.endsWith("/chat/completions")) {
      const opts = (body.stream_options ?? {}) as Record<string, unknown>;
      if (opts.include_usage !== true) {
        body.stream_options = { ...opts, include_usage: true };
        raw = new TextEncoder().encode(JSON.stringify(body));
      }
    }

    const tags = {
      userId: c.req.header("x-marginly-user")?.slice(0, 256) || null,
      orgId: c.req.header("x-marginly-org")?.slice(0, 256) || null,
      feature: c.req.header("x-marginly-feature")?.slice(0, 256) || null,
    };

    // ---- reserve the worst case against every hard budget (fail-open unless a budget is fail-closed)
    const requestId = randomUUID();
    const now = new Date();
    let reservation: Reservation | null = null;
    try {
      const config = await getProjectConfig(database, redis, auth.workspaceId, auth.projectId);
      const prices = await deps.prices.get();
      const price = prices.find(provider, requestModel, now);
      // ponytail: input estimated as body bytes / 3 (over-counts base64 images); a tokenizer if that blocks real traffic.
      const estimate = price
        ? computeCostMicro(price, { tokensIn: Math.ceil((raw?.byteLength ?? 0) / 3), tokensOut: Number.isFinite(maxOut) && maxOut > 0 ? maxOut : DEFAULT_MAX_OUTPUT, tokensCached: 0 })
        : 0n; // unpriced models do not count toward budgets
      const refs: EntityRef[] = [];
      if (config.budgets.some((b) => b.scope === "plan")) {
        if (tags.userId) refs.push({ kind: "user", id: tags.userId });
        if (tags.orgId) refs.push({ kind: "org", id: tags.orgId });
      }
      const planOf = refs.length ? await resolvePlans(database, auth.workspaceId, auth.projectId, refs, redis) : noPlans;
      try {
        const r = await reserve(redis, config, tags, planOf, estimate, requestId, now);
        if (!r.ok) {
          const resetAt = r.reason === "budget_exceeded" ? r.resetAt : r.override.expiresAt;
          const retryAfter = resetAt ? Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000)) : null;
          const headers: Record<string, string> = { "x-should-retry": "false", "x-marginly-budget-exceeded": "true" };
          if (retryAfter) headers["retry-after"] = String(retryAfter);
          const error = r.reason === "budget_exceeded"
            ? {
                type: "budget_exceeded", code: "budget_exceeded", message: `Marginly: budget "${r.budget.name}" exceeded`,
                budget_id: r.budget.id, budget_name: r.budget.name, dimension: r.subject.dimension, value: r.subject.value,
                limit_micro_usd: r.limitMicro.toString(), spent_micro_usd: r.spentMicro.toString(), reset_at: r.resetAt.toISOString(),
              }
            : {
                type: "budget_exceeded", code: "blocked", message: `Marginly: ${r.override.dimension} ${r.override.value} is blocked`,
                dimension: r.override.dimension, value: r.override.value, reset_at: r.override.expiresAt?.toISOString() ?? null,
              };
          return c.json({ error }, 429, headers);
        }
        reservation = r.reservation;
      } catch (err) {
        const closed = applicableHardBudgets(config, tags, planOf, now).find((h) => h.budget.failMode === "closed");
        if (closed) {
          log.error("reserve failed, fail-closed budget", { project_id: auth.projectId, budget_id: closed.budget.id, err: (err as Error).message });
          return fail(c, 503, "state_unavailable", `Marginly: budget "${closed.budget.name}" is fail-closed and cannot be checked right now`);
        }
        log.warn("reserve failed, forwarding (fail-open)", { project_id: auth.projectId, err: (err as Error).message });
      }
    } catch (err) {
      // Config or prices unavailable: nothing can be enforced, so forward (fail-open).
      log.warn("budget check unavailable, forwarding (fail-open)", { project_id: auth.projectId, err: (err as Error).message });
    }

    // ---- forward
    const headers = new Headers();
    for (const [k, v] of Object.entries(c.req.header())) {
      const lk = k.toLowerCase();
      if (!DROP_REQUEST.has(lk) && !lk.startsWith("x-marginly-")) headers.set(lk, v);
    }
    headers.set("accept-encoding", "identity"); // we read usage out of the body
    if (provider === "openai") headers.set("authorization", `Bearer ${upstreamKey}`);
    else if (provider === "anthropic") headers.set("x-api-key", upstreamKey);
    else headers.set("x-goog-api-key", upstreamKey);

    const usage: Usage = { model: null, tokensIn: 0, tokensOut: 0, tokensCached: 0 };
    let finished = false;
    const finish = async (status: "ok" | "error") => {
      if (finished) return;
      finished = true;
      try {
        const model = usage.model ?? requestModel;
        const prices = await deps.prices.get();
        const actual = status === "ok" ? (prices.cost(provider, model, now, usage) ?? 0n) : 0n;
        if (reservation) await settle(redis, reservation, actual).catch((err) => log.warn("settle failed", { err: (err as Error).message }));
        const event: UsageEvent = {
          event_id: requestId, ts: now.getTime(), provider, model, tokens_in: usage.tokensIn, tokens_out: usage.tokensOut,
          tokens_cached: Math.min(usage.tokensCached, usage.tokensIn), latency_ms: Math.round(performance.now() - started), status,
          user_id: tags.userId, org_id: tags.orgId, feature: tags.feature, tags: { via: "gateway" },
        };
        // ponytail: one queue job per call and no retry if Redis is down; batch + local spool if gateway volume needs it.
        await queue.add("batch", { workspaceId: auth.workspaceId, projectId: auth.projectId, receivedAt: Date.now(), events: [event] });
      } catch (err) {
        log.error("usage record failed", { project_id: auth.projectId, request_id: requestId, err: (err as Error).message });
      }
    };

    metrics.gatewayOverheadMs.observe(performance.now() - started);
    let upstream: Response;
    try {
      upstream = await doFetch(`${upstreams[provider]}${upstreamPath}${url.search}`, {
        method: c.req.method, headers, body: raw ?? undefined, signal: c.req.raw.signal,
      });
    } catch (err) {
      void finish("error");
      log.warn("upstream unreachable", { provider, err: (err as Error).message });
      return fail(c, 502, "upstream_unreachable", `Could not reach ${provider}`);
    }

    const outHeaders = new Headers();
    upstream.headers.forEach((v, k) => {
      if (!DROP_RESPONSE.has(k)) outHeaders.set(k, v);
    });
    outHeaders.set("x-marginly-request-id", requestId);
    const ok = upstream.ok;

    if (!upstream.body) {
      void finish(ok ? "ok" : "error");
      return new Response(null, { status: upstream.status, headers: outHeaders });
    }
    if ((upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
      // Pass every chunk straight through while reading usage from the SSE events on the side.
      const sse = sseFolder(provider, usage);
      const reader = upstream.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              sse.end();
              ctrl.close();
              void finish(ok ? "ok" : "error");
              return;
            }
            sse.push(value);
            ctrl.enqueue(value);
          } catch (err) {
            ctrl.error(err);
            void finish(ok && usage.tokensOut > 0 ? "ok" : "error");
          }
        },
        async cancel(reason) {
          // Client went away: the provider bills what it generated, so record what we saw.
          await reader.cancel(reason).catch(() => undefined);
          void finish(ok && usage.tokensOut > 0 ? "ok" : "error");
        },
      });
      return new Response(stream, { status: upstream.status, headers: outHeaders });
    }

    const bytes = new Uint8Array(await upstream.arrayBuffer());
    if (ok) {
      try {
        foldUsage(provider, JSON.parse(new TextDecoder().decode(bytes)), usage);
      } catch {
        // Non-JSON success (e.g. audio): recorded with zero tokens.
      }
    }
    void finish(ok ? "ok" : "error");
    return new Response(bytes, { status: upstream.status, headers: outHeaders });
  });

  app.notFound((c) => c.json({ error: { code: "not_found", message: "Use /openai/..., /anthropic/... or /gemini/..." } }, 404));
  app.onError((err, c) => {
    log.error("unhandled error", { err });
    return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
  });
  return app;
}
