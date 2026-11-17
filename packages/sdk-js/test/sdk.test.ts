import { afterEach, describe, expect, it, vi } from "vitest";
import { BudgetExceeded, Marginly, uuidv7 } from "../src/index";

interface Call {
  url: string;
  method: string;
  body: { events: Record<string, unknown>[] } | null;
  headers: Record<string, string>;
}

/** A scriptable collector: records calls and answers from `respond`. */
function fakeCollector(respond: (call: Call) => Response | Promise<Response> = () => new Response('{"accepted":1}', { status: 202 })) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const call: Call = {
      url: String(input), method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? (JSON.parse(String(init.body)) as Call["body"]) : null,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  const events = () => calls.filter((c) => c.url.endsWith("/v1/events")).flatMap((c) => c.body?.events ?? []);
  return { calls, fetchImpl, events };
}

const sdks: Marginly[] = [];
function sdk(fetchImpl: typeof fetch, opts: Partial<ConstructorParameters<typeof Marginly>[0]> = {}) {
  const m = new Marginly({ apiKey: "mk_test_key", endpoint: "http://collector.test", enforceBudgets: false, fetch: fetchImpl, flushIntervalMs: 20, ...opts });
  sdks.push(m);
  return m;
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(sdks.splice(0).map((m) => m.shutdown()));
});

const SNAPSHOT = {
  v: 1,
  budgets: [{ id: "b1", name: "Per-user cap", scope: "user", value: null, window: "day", limit_micro: "1000000", fail_mode: "open", reset_at: "2030-01-01T00:00:00.000Z" }],
  usage: [] as { budget_id: string; dimension: string; value: string; spent_micro: string; limit_micro: string; enforce: boolean }[],
  blocks: [] as { dimension: string; value: string; until: string | null }[],
  prices: { "openai/gpt-4o": ["2500000", "10000000", "1250000"] },
};

function budgetCollector(snapshot: typeof SNAPSHOT, state: { down?: boolean } = {}) {
  return fakeCollector((call) => {
    if (state.down) throw new Error("ECONNREFUSED");
    if (call.url.endsWith("/v1/budget-state")) {
      if (call.headers["if-none-match"] === '"e1"') return new Response(null, { status: 304 });
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { etag: '"e1"' } });
    }
    return new Response("{}", { status: 202 });
  });
}

describe("batching and delivery", () => {
  it("sends metadata only, with tags from the async context and a client UUIDv7", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    await m.withContext({ userId: "u1", orgId: "o1", feature: "chat", tags: { region: "eu" } }, async () => {
      await new Promise((r) => setTimeout(r, 1)); // context survives awaits
      m.track({ provider: "OpenAI", model: "gpt-4o", tokensIn: 100, tokensOut: 20, tokensCached: 500, latencyMs: 321 });
    });
    await m.flush();
    expect(c.calls[0]!.headers.authorization).toBe("Bearer mk_test_key");
    const [e] = c.events();
    expect(e).toMatchObject({ provider: "openai", model: "gpt-4o", tokens_in: 100, tokens_out: 20, tokens_cached: 100, latency_ms: 321, status: "ok", user_id: "u1", org_id: "o1", feature: "chat", tags: { region: "eu" } });
    expect(e!.event_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(typeof e!.ts).toBe("number");
    expect(Object.keys(e!).sort()).toEqual(["event_id", "feature", "latency_ms", "model", "org_id", "provider", "status", "tags", "tokens_cached", "tokens_in", "tokens_out", "ts", "user_id"]);
  });

  it("flushes on the timer and immediately at the batch size", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl, { maxBatchSize: 5, flushIntervalMs: 30 });
    for (let i = 0; i < 12; i++) m.track({ provider: "openai", model: "gpt-4o" });
    await new Promise((r) => setTimeout(r, 120));
    expect(c.events()).toHaveLength(12);
    expect(c.calls.every((call) => (call.body?.events.length ?? 0) <= 5)).toBe(true);
  });

  it("drops the OLDEST events when the buffer overflows", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl, { maxBufferSize: 3, maxBatchSize: 100, flushIntervalMs: 10_000 });
    for (let i = 0; i < 5; i++) m.track({ provider: "openai", model: `m${i}` });
    expect(m.droppedEvents).toBe(2);
    await m.flush();
    expect(c.events().map((e) => e.model)).toEqual(["m2", "m3", "m4"]);
  });

  it("retries with the SAME event_id and ts, so a resend is idempotent", async () => {
    let fail = true;
    const c = fakeCollector(() => (fail ? new Response("oops", { status: 503 }) : new Response("{}", { status: 202 })));
    const m = sdk(c.fetchImpl, { flushIntervalMs: 10_000 });
    m.track({ provider: "openai", model: "gpt-4o" });
    await m.flush();
    fail = false;
    await m.flush();
    expect(c.calls).toHaveLength(2);
    expect(c.calls[0]!.body!.events[0]).toEqual(c.calls[1]!.body!.events[0]);
  });

  it("opens a circuit breaker after repeated failures and stops calling the collector", async () => {
    const c = fakeCollector(() => {
      throw new Error("ECONNREFUSED");
    });
    const errors: Error[] = [];
    const m = sdk(c.fetchImpl, { flushIntervalMs: 10_000, onError: (e) => errors.push(e) });
    m.track({ provider: "openai", model: "gpt-4o" });
    for (let i = 0; i < 3; i++) await m.flush();
    expect(c.calls).toHaveLength(3);
    for (let i = 0; i < 5; i++) await m.flush(); // breaker open: no network calls
    expect(c.calls).toHaveLength(3);
    expect(errors.length).toBe(3);
    await new Promise((r) => setTimeout(r, 1100)); // first backoff is 1s
    await m.flush();
    expect(c.calls).toHaveLength(4);
  });

  it("drops (does not retry forever) a batch the server rejects as invalid", async () => {
    const c = fakeCollector(() => new Response("bad", { status: 400 }));
    const m = sdk(c.fetchImpl, { flushIntervalMs: 10_000 });
    m.track({ provider: "openai", model: "gpt-4o" });
    await m.flush();
    await m.flush();
    expect(c.calls).toHaveLength(1);
    expect(m.droppedEvents).toBe(1);
  });

  it("never throws, whatever is passed and however the collector or onError behaves", async () => {
    const c = fakeCollector(() => {
      throw new Error("network down");
    });
    const m = sdk(c.fetchImpl, { onError: () => { throw new Error("handler exploded"); } });
    expect(() => m.track({ provider: undefined as unknown as string, model: null as unknown as string, tokensIn: NaN, tokensOut: -5 })).not.toThrow();
    expect(() => m.track({} as never)).not.toThrow();
    await expect(m.flush()).resolves.toBeUndefined();
    await expect(m.syncBudgetState()).resolves.toBeUndefined();
  });

  it("uuidv7 is time-ordered", () => {
    expect(uuidv7(1000) < uuidv7(2000)).toBe(true);
  });
});

describe("provider wrappers", () => {
  it("OpenAI: records usage and returns the provider's own promise untouched", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    const response = { model: "gpt-4o-2024-08-06", usage: { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 200 } }, choices: [{ message: { content: "hi" } }] };
    const apiPromise = Object.assign(Promise.resolve(response), { withResponse: () => "raw" });
    const client = { chat: { completions: { create: vi.fn((_p?: unknown) => apiPromise) } } };
    const wrapped = m.wrapOpenAI(client);
    const returned = m.withContext({ userId: "u9" }, () => wrapped.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: "PROMPT TEXT" }] } as never));
    expect(returned).toBe(apiPromise); // helpers like .withResponse() still work
    expect(await returned).toBe(response);
    await m.flush();
    const [e] = c.events();
    expect(e).toMatchObject({ provider: "openai", model: "gpt-4o-2024-08-06", tokens_in: 1200, tokens_out: 300, tokens_cached: 200, status: "ok", user_id: "u9" });
    expect(JSON.stringify(c.calls)).not.toContain("PROMPT TEXT");
    expect(JSON.stringify(c.calls)).not.toContain('"hi"');
  });

  it("OpenAI streaming: asks for usage, passes every chunk through, records once at the end", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    const chunks = [{ choices: [{ delta: { content: "a" } }] }, { choices: [{ delta: { content: "b" } }] }, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7 }, model: "gpt-4o" }];
    const create = vi.fn(async (_params: unknown) => ({ async *[Symbol.asyncIterator]() { yield* chunks; } }));
    const client = m.wrapOpenAI({ chat: { completions: { create } } });
    const stream = await client.chat.completions.create({ model: "gpt-4o", stream: true, messages: [] } as never);
    expect(create.mock.calls[0]![0]).toMatchObject({ stream_options: { include_usage: true } });
    const seen: unknown[] = [];
    for await (const chunk of stream as AsyncIterable<unknown>) seen.push(chunk);
    expect(seen).toEqual(chunks);
    await m.flush();
    expect(c.events()).toHaveLength(1);
    expect(c.events()[0]).toMatchObject({ tokens_in: 50, tokens_out: 7, status: "ok" });
  });

  it("records an error event and rethrows the provider's error unchanged", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    const boom = new Error("429 from provider");
    const client = m.wrapOpenAI({ chat: { completions: { create: (_p?: unknown) => Promise.reject(boom) } }, responses: { create: (_p?: unknown): unknown => { throw boom; } } });
    await expect(client.chat.completions.create({ model: "gpt-4o" } as never)).rejects.toBe(boom);
    expect(() => client.responses.create({ model: "gpt-4o" } as never)).toThrow(boom);
    await m.flush();
    expect(c.events().map((e) => e.status)).toEqual(["error", "error"]);
  });

  it("a stream that fails midway is recorded as an error with the usage seen so far", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    const client = m.wrapAnthropic({
      messages: {
        create: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "message_start", message: { model: "claude-sonnet-4-6", usage: { input_tokens: 90, cache_read_input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 1 } } };
            throw new Error("connection reset");
          },
        }),
      },
    });
    const stream = (await client.messages.create()) as AsyncIterable<unknown>;
    await expect((async () => { for await (const _ of stream) void _; })()).rejects.toThrow("connection reset");
    await m.flush();
    expect(c.events()[0]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-4-6", tokens_in: 100, tokens_cached: 10, status: "error" });
  });

  it("Anthropic: total input = uncached + cache read + cache write; streaming output from message_delta", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    const client = m.wrapAnthropic({
      messages: {
        create: async (p: { stream?: boolean }) =>
          p.stream
            ? {
                async *[Symbol.asyncIterator]() {
                  yield { type: "message_start", message: { model: "claude-haiku-4-5-20251001", usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } };
                  yield { type: "content_block_delta", delta: { text: "x" } };
                  yield { type: "message_delta", usage: { output_tokens: 42 } };
                },
              }
            : { model: "claude-sonnet-4-6", usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 30 } },
      },
    });
    await client.messages.create({});
    for await (const _ of (await client.messages.create({ stream: true })) as AsyncIterable<unknown>) void _;
    await m.flush();
    expect(c.events()[0]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-4-6", tokens_in: 550, tokens_cached: 400, tokens_out: 30 });
    expect(c.events()[1]).toMatchObject({ model: "claude-haiku-4-5-20251001", tokens_in: 10, tokens_out: 42 });
  });

  it("Gemini: generateContent and generateContentStream (async generator), thinking tokens count as output", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    const ai = m.wrapGemini({
      models: {
        generateContent: async () => ({ modelVersion: "gemini-2.5-flash", usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 40, thoughtsTokenCount: 60, cachedContentTokenCount: 20 } }),
        generateContentStream: async () =>
          (async function* () {
            yield { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 } };
            yield { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 9 } };
          })(),
      },
    });
    await ai.models.generateContent();
    for await (const _ of await ai.models.generateContentStream()) void _;
    await m.flush();
    expect(c.events()[0]).toMatchObject({ provider: "gemini", model: "gemini-2.5-flash", tokens_in: 200, tokens_out: 100, tokens_cached: 20 });
    expect(c.events()[1]).toMatchObject({ provider: "gemini", tokens_in: 10, tokens_out: 9 });
  });

  it("the provider call still succeeds when Marginly is completely down", async () => {
    const c = fakeCollector(() => {
      throw new Error("ECONNREFUSED");
    });
    const m = sdk(c.fetchImpl, { enforceBudgets: true });
    const client = m.wrapOpenAI({ chat: { completions: { create: async (_p?: unknown) => ({ model: "gpt-4o", usage: { prompt_tokens: 1, completion_tokens: 1 } }) } } });
    await m.syncBudgetState();
    const started = performance.now();
    await expect(client.chat.completions.create({ model: "gpt-4o" } as never)).resolves.toMatchObject({ model: "gpt-4o" });
    expect(performance.now() - started).toBeLessThan(50); // no network wait in the call path
    await m.flush();
  });

  it("wrapping twice does not double-count", async () => {
    const c = fakeCollector();
    const m = sdk(c.fetchImpl);
    const client = { chat: { completions: { create: async () => ({ usage: { prompt_tokens: 1, completion_tokens: 1 } }) } } };
    m.wrapOpenAI(m.wrapOpenAI(client));
    await client.chat.completions.create();
    await m.flush();
    expect(c.events()).toHaveLength(1);
  });
});

describe("budget enforcement", () => {
  const call = (m: Marginly, userId: string) => m.withContext({ userId }, () => m.checkBudget());

  it("throws typed BudgetExceeded when the snapshot shows a hard cap reached", async () => {
    const c = budgetCollector({ ...SNAPSHOT, usage: [{ budget_id: "b1", dimension: "user", value: "u1", spent_micro: "1000000", limit_micro: "1000000", enforce: true }] });
    const m = sdk(c.fetchImpl, { enforceBudgets: true, budgetPollMs: 60_000 });
    await m.syncBudgetState();
    expect(() => call(m, "u2")).not.toThrow();
    let caught: unknown;
    try {
      call(m, "u1");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExceeded);
    expect(caught).toMatchObject({ reason: "budget_exceeded", budgetId: "b1", dimension: "user", value: "u1", limitMicroUsd: 1_000_000n, spentMicroUsd: 1_000_000n });
    expect((caught as BudgetExceeded).resetAt?.toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });

  it("blocks the wrapped call before it reaches the provider", async () => {
    const c = budgetCollector({ ...SNAPSHOT, usage: [{ budget_id: "b1", dimension: "user", value: "u1", spent_micro: "2000000", limit_micro: "1000000", enforce: true }] });
    const m = sdk(c.fetchImpl, { enforceBudgets: true });
    await m.syncBudgetState();
    const create = vi.fn(async () => ({}));
    const client = m.wrapOpenAI({ chat: { completions: { create } } });
    expect(() => m.withContext({ userId: "u1" }, () => client.chat.completions.create())).toThrow(BudgetExceeded);
    expect(create).not.toHaveBeenCalled();
  });

  it("adds this process's own spend between syncs", async () => {
    const c = budgetCollector(SNAPSHOT); // server knows of no usage yet; limit is $1.00
    const m = sdk(c.fetchImpl, { enforceBudgets: true, flushIntervalMs: 10_000 });
    await m.syncBudgetState();
    // gpt-4o: 100k in ($0.25) + 10k out ($0.10) = $0.35 per call
    const spend = () => m.withContext({ userId: "u1" }, () => m.track({ provider: "openai", model: "gpt-4o", tokensIn: 100_000, tokensOut: 10_000 }));
    spend();
    spend();
    expect(() => call(m, "u1")).not.toThrow(); // $0.70
    spend();
    expect(() => call(m, "u1")).toThrow(BudgetExceeded); // $1.05 >= $1.00
    expect(() => call(m, "u2")).not.toThrow(); // someone else's budget is untouched
  });

  it("honours overrides published by the server (allowlist => enforce: false; raised limit)", async () => {
    const c = budgetCollector({
      ...SNAPSHOT,
      usage: [
        { budget_id: "b1", dimension: "user", value: "vip", spent_micro: "9000000", limit_micro: "1000000", enforce: false },
        { budget_id: "b1", dimension: "user", value: "raised", spent_micro: "3000000", limit_micro: "5000000", enforce: true },
      ],
    });
    const m = sdk(c.fetchImpl, { enforceBudgets: true });
    await m.syncBudgetState();
    expect(() => call(m, "vip")).not.toThrow();
    expect(() => call(m, "raised")).not.toThrow();
  });

  it("throws for blocked tags (runaway-loop auto-block) and ignores expired blocks", async () => {
    const c = budgetCollector({ ...SNAPSHOT, blocks: [{ dimension: "user", value: "loop", until: "2099-01-01T00:00:00Z" }, { dimension: "user", value: "old", until: "2020-01-01T00:00:00Z" }] });
    const m = sdk(c.fetchImpl, { enforceBudgets: true });
    await m.syncBudgetState();
    expect(() => call(m, "old")).not.toThrow();
    try {
      call(m, "loop");
      expect.unreachable();
    } catch (err) {
      expect(err).toMatchObject({ name: "BudgetExceeded", reason: "blocked", value: "loop" });
    }
  });

  it("fails OPEN when state is stale or was never fetched", async () => {
    const state = { down: true };
    const exceeded = { ...SNAPSHOT, usage: [{ budget_id: "b1", dimension: "user", value: "u1", spent_micro: "5000000", limit_micro: "1000000", enforce: true }] };
    const c = budgetCollector(exceeded, state);
    const m = sdk(c.fetchImpl, { enforceBudgets: true, budgetPollMs: 60_000 });
    await m.syncBudgetState();
    expect(() => call(m, "u1")).not.toThrow(); // never synced: nothing known

    state.down = false;
    await m.syncBudgetState();
    expect(() => call(m, "u1")).toThrow(BudgetExceeded);

    vi.useFakeTimers({ now: Date.now() + 4 * 60_000 }); // > 3 poll intervals without a successful sync
    expect(() => call(m, "u1")).not.toThrow();
  });

  it("fails CLOSED for a fail-closed budget when state is stale", async () => {
    const closed = { ...SNAPSHOT, budgets: [{ ...SNAPSHOT.budgets[0]!, fail_mode: "closed" }] };
    const c = budgetCollector(closed);
    const m = sdk(c.fetchImpl, { enforceBudgets: true, budgetPollMs: 60_000 });
    await m.syncBudgetState();
    expect(() => call(m, "u1")).not.toThrow(); // fresh, under limit
    vi.useFakeTimers({ now: Date.now() + 4 * 60_000 });
    try {
      call(m, "u1");
      expect.unreachable();
    } catch (err) {
      expect(err).toMatchObject({ name: "BudgetExceeded", reason: "state_unavailable", budgetId: "b1" });
    }
  });

  it("uses conditional requests (ETag) and polls faster past 80%", async () => {
    const c = budgetCollector({ ...SNAPSHOT, usage: [{ budget_id: "b1", dimension: "user", value: "u1", spent_micro: "850000", limit_micro: "1000000", enforce: true }] });
    const m = sdk(c.fetchImpl, { enforceBudgets: true, budgetPollMs: 60_000 });
    await m.syncBudgetState();
    await m.syncBudgetState();
    const polls = c.calls.filter((x) => x.url.endsWith("/v1/budget-state"));
    expect(polls.at(-1)!.headers["if-none-match"]).toBe('"e1"');
    expect((m as unknown as { nextPollMs(): number }).nextPollMs()).toBe(5_000);
  });
});
