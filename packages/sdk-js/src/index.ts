/**
 * Marginly SDK for JavaScript / TypeScript. Zero dependencies.
 *
 *   const marginly = new Marginly({ apiKey: process.env.MARGINLY_KEY!, endpoint: "https://collector.example.com" });
 *   const openai = marginly.wrapOpenAI(new OpenAI());
 *   await marginly.withContext({ userId: "u_42", feature: "chat" }, () => openai.chat.completions.create({ ... }));
 *
 * Guarantees:
 *  - Marginly being slow, down or wrong never breaks or delays your LLM call (fail-open).
 *    The only exception this SDK raises on purpose is BudgetExceeded, for hard caps you configured.
 *  - Only metadata is sent: model, token counts, latency, status and your tags. Never prompts or responses.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface Tags {
  userId?: string | null;
  orgId?: string | null;
  feature?: string | null;
  /** Extra low-cardinality labels (max 20). Do not put prompt or response text here. */
  tags?: Record<string, string | number | boolean>;
}

export interface MarginlyOptions {
  /** Project key (mk_live_... / mk_test_...). */
  apiKey: string;
  /** Collector base URL. Defaults to the MARGINLY_ENDPOINT env var. */
  endpoint?: string;
  /** Flush at least this often. Default 2000 ms. */
  flushIntervalMs?: number;
  /** Flush as soon as this many events are buffered; also the max events per request. Default 100. */
  maxBatchSize?: number;
  /** Buffer cap. When full, the OLDEST events are dropped. Default 10000. */
  maxBufferSize?: number;
  /** Poll budget state and throw BudgetExceeded on hard-cap breach. Default true. */
  enforceBudgets?: boolean;
  /** Budget-state poll interval. Default 30000 ms (5000 ms once any budget passes 80%). */
  budgetPollMs?: number;
  /** Ask OpenAI to include usage in streamed chat completions (adds a final chunk with empty `choices`). Default true. */
  openaiStreamUsage?: boolean;
  /** Called with internal errors (network failures, dropped events). Never throw from here. */
  onError?: (error: Error) => void;
  /** Custom fetch (tests, proxies). */
  fetch?: typeof fetch;
}

export interface TrackInput extends Tags {
  provider: string;
  model: string;
  tokensIn?: number;
  tokensOut?: number;
  /** Subset of tokensIn served from the provider cache. */
  tokensCached?: number;
  latencyMs?: number;
  status?: "ok" | "error";
}

interface WireEvent {
  event_id: string;
  ts: number;
  provider: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
  tokens_cached: number;
  latency_ms?: number;
  status: "ok" | "error";
  user_id?: string;
  org_id?: string;
  feature?: string;
  tags?: Record<string, string | number | boolean>;
}

export type BudgetExceededReason = "budget_exceeded" | "blocked" | "state_unavailable";

/** Thrown before an LLM call when a hard cap is reached, the caller is blocked, or a fail-closed budget cannot be checked. */
export class BudgetExceeded extends Error {
  readonly reason: BudgetExceededReason;
  readonly budgetId: string | null;
  readonly budgetName: string | null;
  readonly dimension: string | null;
  readonly value: string | null;
  readonly limitMicroUsd: bigint | null;
  readonly spentMicroUsd: bigint | null;
  /** When the budget window resets (or the block expires), if known. */
  readonly resetAt: Date | null;

  constructor(init: {
    reason: BudgetExceededReason; message: string; budgetId?: string | null; budgetName?: string | null; dimension?: string | null;
    value?: string | null; limitMicroUsd?: bigint | null; spentMicroUsd?: bigint | null; resetAt?: Date | null;
  }) {
    super(init.message);
    this.name = "BudgetExceeded";
    this.reason = init.reason;
    this.budgetId = init.budgetId ?? null;
    this.budgetName = init.budgetName ?? null;
    this.dimension = init.dimension ?? null;
    this.value = init.value ?? null;
    this.limitMicroUsd = init.limitMicroUsd ?? null;
    this.spentMicroUsd = init.spentMicroUsd ?? null;
    this.resetAt = init.resetAt ?? null;
  }
}

interface Snapshot {
  v: 1;
  budgets: { id: string; name: string; scope: string; value: string | null; window: string; limit_micro: string; fail_mode: "open" | "closed"; reset_at: string }[];
  usage: { budget_id: string; dimension: string; value: string; spent_micro: string; limit_micro: string; enforce: boolean }[];
  blocks: { dimension: string; value: string; until: string | null }[];
  prices: Record<string, [string, string, string]>;
}

const UUID_HEX: string[] = Array.from({ length: 256 }, (_, i) => (i + 0x100).toString(16).slice(1));

/** RFC 9562 UUIDv7 (time-ordered). Generated client-side so retries are idempotent. */
export function uuidv7(now: number = Date.now()): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  b[0] = Math.floor(now / 2 ** 40) & 0xff;
  b[1] = Math.floor(now / 2 ** 32) & 0xff;
  b[2] = Math.floor(now / 2 ** 24) & 0xff;
  b[3] = Math.floor(now / 2 ** 16) & 0xff;
  b[4] = Math.floor(now / 2 ** 8) & 0xff;
  b[5] = now & 0xff;
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  let s = "";
  for (let i = 0; i < 16; i++) {
    s += UUID_HEX[b[i]!];
    if (i === 3 || i === 5 || i === 7 || i === 9) s += "-";
  }
  return s;
}

const MTOK = 1_000_000n;
/** Local spend is kept this long after a sync, to cover events still travelling the pipeline. */
const LOCAL_SPEND_GRACE_MS = 10_000;
const BREAKER_THRESHOLD = 3;
const BREAKER_MAX_BACKOFF_MS = 60_000;
const REQUEST_TIMEOUT_MS = 5_000;

function modelCandidates(model: string): string[] {
  const m = model.trim().toLowerCase().replace(/^models\//, "");
  const stripped = m
    .replace(/[-@](\d{4}-\d{2}-\d{2}|\d{8})$/, "")
    .replace(/-(latest|preview(-\d{2}-\d{2,4})?|exp(-\d{2}-?\d{2})?|\d{3})$/, "");
  return stripped !== m && stripped ? [m, stripped] : [m];
}

type AnyFn = (...args: unknown[]) => unknown;
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

interface Usage {
  model?: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
}

/** Reads usage out of a provider response or stream chunk. Returns null when the object carries none. */
type UsageReader = (payload: unknown, acc: Usage) => void;

const readOpenAI: UsageReader = (payload, acc) => {
  if (!isObj(payload)) return;
  // Responses API stream events wrap the final response.
  const body = payload.type === "response.completed" && isObj(payload.response) ? payload.response : payload;
  if (typeof body.model === "string") acc.model = body.model;
  const u = body.usage;
  if (!isObj(u)) return;
  if ("prompt_tokens" in u || "completion_tokens" in u) {
    acc.tokensIn = num(u.prompt_tokens);
    acc.tokensOut = num(u.completion_tokens);
    acc.tokensCached = isObj(u.prompt_tokens_details) ? num(u.prompt_tokens_details.cached_tokens) : 0;
  } else {
    acc.tokensIn = num(u.input_tokens);
    acc.tokensOut = num(u.output_tokens);
    acc.tokensCached = isObj(u.input_tokens_details) ? num(u.input_tokens_details.cached_tokens) : 0;
  }
};

const readAnthropic: UsageReader = (payload, acc) => {
  if (!isObj(payload)) return;
  // Non-streaming Message, or stream events: message_start carries input usage, message_delta the output total.
  const message = payload.type === "message_start" && isObj(payload.message) ? payload.message : payload;
  if (typeof message.model === "string") acc.model = message.model;
  const u = message.usage;
  if (!isObj(u)) return;
  if ("input_tokens" in u && u.input_tokens !== null) {
    const cacheRead = num(u.cache_read_input_tokens);
    // Anthropic reports uncached, cache-read and cache-write input separately; Marginly's tokens_in is the total.
    acc.tokensIn = num(u.input_tokens) + cacheRead + num(u.cache_creation_input_tokens);
    acc.tokensCached = cacheRead;
  }
  if ("output_tokens" in u) acc.tokensOut = num(u.output_tokens);
};

const readGemini: UsageReader = (payload, acc) => {
  if (!isObj(payload)) return;
  const body = isObj(payload.response) && !("usageMetadata" in payload) ? payload.response : payload;
  if (typeof body.modelVersion === "string") acc.model = body.modelVersion;
  const u = body.usageMetadata;
  if (!isObj(u)) return;
  acc.tokensIn = num(u.promptTokenCount);
  // Thinking tokens are billed as output.
  acc.tokensOut = num(u.candidatesTokenCount) + num(u.thoughtsTokenCount);
  acc.tokensCached = num(u.cachedContentTokenCount);
};

export class Marginly {
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly maxBufferSize: number;
  private readonly enforceBudgets: boolean;
  private readonly budgetPollMs: number;
  private readonly openaiStreamUsage: boolean;
  private readonly onError: (error: Error) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly als = new AsyncLocalStorage<Tags>();

  private buffer: WireEvent[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private consecutiveFailures = 0;
  private breakerOpenUntil = 0;
  private closed = false;
  /** Events discarded because the buffer was full or the server rejected them. */
  droppedEvents = 0;

  private snapshot: Snapshot | null = null;
  private etag: string | null = null;
  private lastSyncAt = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private localSpend: { key: string; cost: bigint; at: number }[] = [];

  constructor(options: MarginlyOptions) {
    if (!options?.apiKey) throw new Error("Marginly: apiKey is required");
    const endpoint = options.endpoint ?? (typeof process !== "undefined" ? process.env?.MARGINLY_ENDPOINT : undefined);
    if (!endpoint) throw new Error("Marginly: endpoint is required (or set MARGINLY_ENDPOINT)");
    this.apiKey = options.apiKey;
    this.endpoint = endpoint.replace(/\/+$/, "");
    this.flushIntervalMs = options.flushIntervalMs ?? 2_000;
    this.maxBatchSize = Math.min(options.maxBatchSize ?? 100, 1_000);
    this.maxBufferSize = options.maxBufferSize ?? 10_000;
    this.enforceBudgets = options.enforceBudgets ?? true;
    this.budgetPollMs = options.budgetPollMs ?? 30_000;
    this.openaiStreamUsage = options.openaiStreamUsage ?? true;
    this.onError = options.onError ?? (() => undefined);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    if (this.enforceBudgets) this.schedulePoll(0);
    if (typeof process !== "undefined" && typeof process.once === "function") {
      process.once("beforeExit", () => void this.flush());
    }
  }

  // ---------------------------------------------------------------- context

  /** Run `fn` with tags attached to every LLM call made inside it (including nested async work). */
  withContext<T>(tags: Tags, fn: () => T): T {
    return this.als.run({ ...this.als.getStore(), ...tags, tags: { ...this.als.getStore()?.tags, ...tags.tags } }, fn);
  }

  /** Tags currently in effect. */
  context(): Tags {
    return this.als.getStore() ?? {};
  }

  // ---------------------------------------------------------------- tracking

  /** Record one LLM call. Never throws and never blocks: the event is buffered and sent in the background. */
  track(input: TrackInput): void {
    try {
      if (this.closed) return;
      const ctx = this.context();
      const userId = input.userId ?? ctx.userId ?? undefined;
      const orgId = input.orgId ?? ctx.orgId ?? undefined;
      const feature = input.feature ?? ctx.feature ?? undefined;
      const tags = { ...ctx.tags, ...input.tags };
      const tokensIn = num(input.tokensIn);
      const event: WireEvent = {
        event_id: uuidv7(),
        ts: Date.now(),
        provider: String(input.provider).toLowerCase(),
        model: String(input.model),
        tokens_in: tokensIn,
        tokens_out: num(input.tokensOut),
        tokens_cached: Math.min(num(input.tokensCached), tokensIn),
        status: input.status === "error" ? "error" : "ok",
      };
      if (input.latencyMs !== undefined) event.latency_ms = num(input.latencyMs);
      if (userId) event.user_id = String(userId).slice(0, 256);
      if (orgId) event.org_id = String(orgId).slice(0, 256);
      if (feature) event.feature = String(feature).slice(0, 256);
      if (Object.keys(tags).length) event.tags = tags;

      this.buffer.push(event);
      if (this.buffer.length > this.maxBufferSize) {
        const overflow = this.buffer.length - this.maxBufferSize;
        this.buffer.splice(0, overflow); // drop oldest
        this.droppedEvents += overflow;
      }
      this.addLocalSpend(event);
      if (this.buffer.length >= this.maxBatchSize) void this.flush();
      else this.scheduleFlush();
    } catch (err) {
      this.report(err);
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.closed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushIntervalMs);
    (this.flushTimer as { unref?: () => void }).unref?.();
  }

  /** Send buffered events now. Resolves when the attempt finishes; never rejects. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    while (this.buffer.length) {
      // Circuit breaker: after repeated failures, stop calling the collector until the backoff passes.
      if (Date.now() < this.breakerOpenUntil) {
        this.scheduleFlush();
        return;
      }
      const batch = this.buffer.splice(0, this.maxBatchSize);
      let retry = false;
      try {
        const res = await this.fetchImpl(`${this.endpoint}/v1/events`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify({ events: batch }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          keepalive: true,
        });
        // 5xx, 408 and 429 are worth retrying; other 4xx mean the batch itself is unacceptable.
        retry = res.status >= 500 || res.status === 408 || res.status === 429;
        if (!retry && !res.ok) {
          this.droppedEvents += batch.length;
          this.report(new Error(`Marginly rejected ${batch.length} events (HTTP ${res.status})`));
        }
        if (retry) throw new Error(`collector answered HTTP ${res.status}`);
        this.consecutiveFailures = 0;
      } catch (err) {
        // Put the batch back at the front (events keep their id and ts, so a resend is idempotent).
        this.buffer.unshift(...batch);
        if (this.buffer.length > this.maxBufferSize) {
          const overflow = this.buffer.length - this.maxBufferSize;
          this.buffer.splice(0, overflow);
          this.droppedEvents += overflow;
        }
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= BREAKER_THRESHOLD) {
          const backoff = Math.min(1_000 * 2 ** (this.consecutiveFailures - BREAKER_THRESHOLD), BREAKER_MAX_BACKOFF_MS);
          this.breakerOpenUntil = Date.now() + backoff;
        }
        this.report(err);
        this.scheduleFlush();
        return;
      }
    }
  }

  /** Flush and stop background timers. Call on graceful shutdown. */
  async shutdown(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.breakerOpenUntil = 0;
    await this.flush();
    this.closed = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }

  private report(err: unknown): void {
    try {
      this.onError(err instanceof Error ? err : new Error(String(err)));
    } catch {
      // onError must never break the host application
    }
  }

  // ---------------------------------------------------------------- budgets

  private schedulePoll(delayMs: number): void {
    if (this.closed) return;
    this.pollTimer = setTimeout(() => void this.syncBudgetState().finally(() => this.schedulePoll(this.nextPollMs())), delayMs);
    (this.pollTimer as { unref?: () => void }).unref?.();
  }

  /** Poll faster once any tracked subject is past 80% of its limit. */
  private nextPollMs(): number {
    const near = this.snapshot?.usage.some((u) => BigInt(u.spent_micro) * 100n >= BigInt(u.limit_micro) * 80n);
    return near ? Math.min(5_000, this.budgetPollMs) : this.budgetPollMs;
  }

  private syncing: Promise<void> | null = null;

  /** Fetch the budget-state snapshot (conditional GET). Never rejects. Concurrent calls share one request. */
  syncBudgetState(): Promise<void> {
    this.syncing ??= this.doSync().finally(() => (this.syncing = null));
    return this.syncing;
  }

  private async doSync(): Promise<void> {
    try {
      const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}` };
      if (this.etag) headers["if-none-match"] = this.etag;
      const res = await this.fetchImpl(`${this.endpoint}/v1/budget-state`, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.status === 304) {
        this.lastSyncAt = Date.now();
      } else if (res.ok) {
        this.snapshot = (await res.json()) as Snapshot;
        this.etag = res.headers.get("etag");
        this.lastSyncAt = Date.now();
      } else {
        throw new Error(`budget-state answered HTTP ${res.status}`);
      }
      const cutoff = this.lastSyncAt - LOCAL_SPEND_GRACE_MS;
      this.localSpend = this.localSpend.filter((s) => s.at > cutoff);
    } catch (err) {
      this.report(err);
    }
  }

  private priceOf(provider: string, model: string): [bigint, bigint, bigint] | null {
    const prices = this.snapshot?.prices;
    if (!prices) return null;
    for (const m of modelCandidates(model)) {
      const p = prices[`${provider}/${m}`];
      if (p) return [BigInt(p[0]), BigInt(p[1]), BigInt(p[2])];
    }
    return null;
  }

  private valueFor(scope: string, tags: { userId?: string | null; orgId?: string | null; feature?: string | null }): string | null {
    if (scope === "project") return "";
    if (scope === "user") return tags.userId || null;
    if (scope === "org") return tags.orgId || null;
    if (scope === "feature") return tags.feature || null;
    return null;
  }

  /** Remember what this process just spent, so a burst between syncs still trips the cap. */
  private addLocalSpend(e: WireEvent): void {
    if (!this.enforceBudgets || !this.snapshot?.budgets.length) return;
    const price = this.priceOf(e.provider, e.model);
    if (!price) return;
    const cached = BigInt(e.tokens_cached);
    const cost = ((BigInt(e.tokens_in) - cached) * price[0] + BigInt(e.tokens_out) * price[1] + cached * price[2] + MTOK / 2n) / MTOK;
    if (cost <= 0n) return;
    const tags = { userId: e.user_id, orgId: e.org_id, feature: e.feature };
    const at = Date.now();
    for (const b of this.snapshot.budgets) {
      if (b.scope === "plan") {
        // Plan membership is resolved server-side; local spend is attributed once the subject shows up in `usage`.
        for (const u of this.snapshot.usage) {
          if (u.budget_id === b.id && this.valueFor(u.dimension, tags) === u.value) this.localSpend.push({ key: `${b.id}|${u.dimension}|${u.value}`, cost, at });
        }
        continue;
      }
      const value = this.valueFor(b.scope, tags);
      if (value === null || (b.value !== null && b.value !== value)) continue;
      this.localSpend.push({ key: `${b.id}|${b.scope}|${value}`, cost, at });
    }
  }

  private localFor(key: string): bigint {
    let total = 0n;
    for (const s of this.localSpend) if (s.key === key) total += s.cost;
    return total;
  }

  /**
   * Throw BudgetExceeded if a hard cap applies to these tags (defaults to the current context).
   * Synchronous and local: it reads the cached snapshot plus this process's own recent spend,
   * so it adds no network latency to your LLM call.
   *
   * If budget state is stale or unreachable the check passes (fail-open), unless a matching
   * budget is configured fail-closed.
   */
  checkBudget(tags: Tags = this.context()): void {
    if (!this.enforceBudgets) return;
    const snap = this.snapshot;
    if (!snap) return; // never synced: nothing is known, fail-open
    const now = Date.now();

    for (const block of snap.blocks) {
      if (block.until && Date.parse(block.until) <= now) continue;
      if (this.valueFor(block.dimension, tags) === block.value) {
        throw new BudgetExceeded({
          reason: "blocked", message: `Marginly: ${block.dimension} ${block.value} is blocked`, dimension: block.dimension,
          value: block.value, resetAt: block.until ? new Date(block.until) : null,
        });
      }
    }

    const stale = now - this.lastSyncAt > Math.max(this.budgetPollMs * 3, 15_000);
    for (const b of snap.budgets) {
      const candidates: { dimension: string; value: string; spent: bigint; limit: bigint; enforce: boolean }[] = [];
      if (b.scope === "plan") {
        for (const u of snap.usage) {
          if (u.budget_id === b.id && this.valueFor(u.dimension, tags) === u.value)
            candidates.push({ dimension: u.dimension, value: u.value, spent: BigInt(u.spent_micro), limit: BigInt(u.limit_micro), enforce: u.enforce });
        }
      } else {
        const value = this.valueFor(b.scope, tags);
        if (value === null || (b.value !== null && b.value !== value)) continue;
        const u = snap.usage.find((x) => x.budget_id === b.id && x.dimension === b.scope && x.value === value);
        candidates.push({
          dimension: b.scope, value, spent: u ? BigInt(u.spent_micro) : 0n, limit: u ? BigInt(u.limit_micro) : BigInt(b.limit_micro),
          enforce: u ? u.enforce : true,
        });
      }
      for (const c of candidates) {
        if (!c.enforce) continue;
        if (stale) {
          if (b.fail_mode === "closed") {
            throw new BudgetExceeded({
              reason: "state_unavailable", message: `Marginly: budget "${b.name}" is fail-closed and its state could not be refreshed`,
              budgetId: b.id, budgetName: b.name, dimension: c.dimension, value: c.value, limitMicroUsd: c.limit,
            });
          }
          continue; // fail-open
        }
        const spent = c.spent + this.localFor(`${b.id}|${c.dimension}|${c.value}`);
        if (spent >= c.limit) {
          throw new BudgetExceeded({
            reason: "budget_exceeded",
            message: `Marginly: budget "${b.name}" exceeded for ${c.dimension === "project" ? "this project" : `${c.dimension} ${c.value}`}`,
            budgetId: b.id, budgetName: b.name, dimension: c.dimension, value: c.value, limitMicroUsd: c.limit, spentMicroUsd: spent,
            resetAt: new Date(b.reset_at),
          });
        }
      }
    }
  }

  // ---------------------------------------------------------------- provider wrappers

  /** Instrument an OpenAI client (chat.completions.create and responses.create, streaming included). Returns the same client. */
  wrapOpenAI<T extends object>(client: T): T {
    const c = client as Obj;
    const prepare = (params: unknown): unknown => {
      // Without include_usage, OpenAI streams carry no token counts at all.
      if (this.openaiStreamUsage && isObj(params) && params.stream === true && !isObj(params.stream_options)) {
        return { ...params, stream_options: { include_usage: true } };
      }
      return params;
    };
    if (isObj(c.chat) && isObj(c.chat.completions)) this.patch(c.chat.completions, "create", "openai", readOpenAI, prepare);
    if (isObj(c.responses)) this.patch(c.responses, "create", "openai", readOpenAI);
    return client;
  }

  /** Instrument an Anthropic client (messages.create, and messages.stream which is built on it). Returns the same client. */
  wrapAnthropic<T extends object>(client: T): T {
    const c = client as Obj;
    if (isObj(c.messages)) this.patch(c.messages, "create", "anthropic", readAnthropic);
    if (isObj(c.beta) && isObj(c.beta.messages)) this.patch(c.beta.messages, "create", "anthropic", readAnthropic);
    return client;
  }

  /**
   * Instrument a Gemini client. Supports @google/genai (`ai.models.generateContent[Stream]`) and a
   * @google/generative-ai model object (`model.generateContent[Stream]`). Returns the same object.
   */
  wrapGemini<T extends object>(client: T): T {
    const c = client as Obj;
    const target = isObj(c.models) ? c.models : c;
    const fallbackModel = typeof c.model === "string" ? c.model : undefined;
    for (const method of ["generateContent", "generateContentStream"]) {
      if (typeof target[method] === "function") this.patch(target, method, "gemini", readGemini, undefined, fallbackModel);
    }
    return client;
  }

  private patch(
    target: Obj, method: string, provider: string, read: UsageReader, prepare?: (params: unknown) => unknown, fallbackModel?: string,
  ): void {
    const original = target[method];
    if (typeof original !== "function" || (original as { __marginly?: boolean }).__marginly) return;
    const wrapped = (...args: unknown[]): unknown => {
      // The one intentional throw: a hard cap. Everything else in here is best-effort.
      this.checkBudget();
      const tags = this.context();
      const started = Date.now();
      const params = args[0];
      const acc: Usage = { tokensIn: 0, tokensOut: 0, tokensCached: 0, model: isObj(params) && typeof params.model === "string" ? params.model : fallbackModel };
      let finished = false;
      const finish = (status: "ok" | "error") => {
        if (finished) return;
        finished = true;
        this.als.run(tags, () =>
          this.track({ provider, model: acc.model ?? "unknown", tokensIn: acc.tokensIn, tokensOut: acc.tokensOut, tokensCached: acc.tokensCached, latencyMs: Date.now() - started, status }),
        );
      };
      const observe = (payload: unknown) => {
        try {
          read(payload, acc);
        } catch (err) {
          this.report(err);
        }
      };

      let callArgs = args;
      try {
        if (prepare) callArgs = [prepare(params), ...args.slice(1)];
      } catch (err) {
        this.report(err);
      }

      let result: unknown;
      try {
        result = (original as AnyFn).apply(target, callArgs);
      } catch (err) {
        finish("error");
        throw err;
      }
      if (!isObj(result) || typeof (result as { then?: unknown }).then !== "function") {
        observe(result);
        finish("ok");
        return result;
      }
      // Observe on a side branch and return the provider's own promise untouched, so SDK-specific
      // helpers on it (e.g. .withResponse()) keep working and rejections reach the caller unchanged.
      (result as unknown as Promise<unknown>).then(
        (value) => {
          try {
            if (this.observeStream(value, observe, finish)) return;
            observe(value);
            finish("ok");
          } catch (err) {
            this.report(err);
          }
        },
        () => finish("error"),
      );
      return result;
    };
    (wrapped as { __marginly?: boolean }).__marginly = true;
    target[method] = wrapped;
  }

  /**
   * If `value` is a stream, tap it in place so every chunk passes through `observe` and the
   * event is recorded when the stream ends, errors or is abandoned. Returns false for non-streams.
   */
  private observeStream(value: unknown, observe: (chunk: unknown) => void, finish: (status: "ok" | "error") => void): boolean {
    if (!isObj(value)) return false;
    const tap = (iterator: Obj): void => {
      const next = (iterator.next as AnyFn).bind(iterator);
      iterator.next = async (...a: unknown[]) => {
        try {
          const r = (await next(...a)) as IteratorResult<unknown>;
          if (r.done) finish("ok");
          else observe(r.value);
          return r;
        } catch (err) {
          finish("error");
          throw err;
        }
      };
      if (typeof iterator.return === "function") {
        const ret = (iterator.return as AnyFn).bind(iterator);
        iterator.return = async (...a: unknown[]) => {
          finish("ok"); // consumer stopped early: record what we saw
          return ret(...a);
        };
      }
    };
    // @google/generative-ai returns { stream, response }.
    if (isObj(value.stream) && typeof value.stream.next === "function") {
      tap(value.stream);
      return true;
    }
    if (typeof value.next === "function" && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function") {
      tap(value); // async generator (Gemini)
      return true;
    }
    const makeIterator = (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
    if (typeof makeIterator === "function") {
      (value as { [Symbol.asyncIterator]: () => unknown })[Symbol.asyncIterator] = () => {
        const iterator = (makeIterator as AnyFn).call(value) as Obj;
        tap(iterator);
        return iterator;
      };
      return true;
    }
    return false;
  }
}

export default Marginly;
