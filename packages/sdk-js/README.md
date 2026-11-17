# @marginly/sdk

Per-user LLM cost tracking and budget enforcement for OpenAI, Anthropic and Gemini.
Node 18+, zero dependencies, TypeScript types included.

- **Never breaks your call.** If Marginly is slow, down or wrong, your LLM request still goes
  through unchanged and without added latency. The only error the SDK throws on purpose is
  `BudgetExceeded`, for hard caps you configured.
- **Metadata only.** Model, token counts, latency, status and your tags. Never prompts or responses.

## Install

```sh
npm install @marginly/sdk
```

Not yet on the npm registry for v0.1: build it from this repo (`npm run build -w @marginly/sdk`)
and install the folder (`npm install /path/to/marginly/packages/sdk-js`).

## Quick start

```ts
import OpenAI from "openai";
import { Marginly } from "@marginly/sdk";

const marginly = new Marginly({
  apiKey: process.env.MARGINLY_KEY!,                 // mk_live_... from the dashboard
  endpoint: "https://collector.your-marginly.com",   // or set MARGINLY_ENDPOINT
});
const openai = marginly.wrapOpenAI(new OpenAI());

// Tag every call made inside the callback (async-safe, via AsyncLocalStorage).
await marginly.withContext({ userId: "user_123", orgId: "org_42", feature: "chat" }, () =>
  openai.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hello" }] }),
);
```

`withContext` usually goes in your request middleware, so every LLM call made while serving a
request is attributed to that customer:

```ts
app.use((req, res, next) => marginly.withContext({ userId: req.user?.id, orgId: req.user?.orgId }, next));
```

Nested contexts merge (inner values win).

### Anthropic and Gemini

```ts
const anthropic = marginly.wrapAnthropic(new Anthropic());       // messages.create and messages.stream
const ai = marginly.wrapGemini(new GoogleGenAI({}));             // ai.models.generateContent[Stream]
```

`wrapOpenAI` covers `chat.completions.create` and `responses.create`; `wrapGemini` also accepts a
`@google/generative-ai` model object. Streaming is supported for all three; usage is recorded when
the stream finishes (or is abandoned). Each wrapper returns the same client object.

### Anything else: `track`

```ts
marginly.track({ provider: "openai", model: "gpt-4o", tokensIn: 1200, tokensOut: 300, latencyMs: 840, userId: "user_123", feature: "search" });
```

Never throws, never blocks; tags from the current context fill in anything you leave out.

## Budgets

With `enforceBudgets` on (the default), the SDK keeps a snapshot of your hard caps and checks it
before each wrapped call, locally and synchronously:

```ts
import { BudgetExceeded } from "@marginly/sdk";

try {
  await marginly.withContext({ userId }, () => openai.chat.completions.create(params));
} catch (err) {
  if (err instanceof BudgetExceeded) {
    // err.reason: "budget_exceeded" | "blocked" | "state_unavailable"
    // err.budgetName, err.dimension, err.value, err.limitMicroUsd, err.resetAt
    return res.status(402).json({ error: "Monthly AI limit reached", resetAt: err.resetAt });
  }
  throw err;
}
```

`marginly.checkBudget()` runs the same check without making a call (uses the current context).

SDK enforcement is **best effort**: the snapshot refreshes every 30 s (every 5 s once anything is
past 80%; the server caches it for up to 3 s) and the SDK adds its own unsynced spend, so a burst
across many processes can overshoot a cap by about one poll interval (plus ~3 s) of spend per
process. Use the gateway when a cap must be strict.
Budgets marked fail-closed block with `reason: "state_unavailable"` if the snapshot cannot be
refreshed for three poll intervals; all others fail open.

## Options

| Option | Default | |
|---|---|---|
| `apiKey` | required | Project key |
| `endpoint` | `MARGINLY_ENDPOINT` | Collector base URL |
| `flushIntervalMs` | 2000 | Send buffered events at least this often |
| `maxBatchSize` | 100 | Flush when this many events are buffered (max per request) |
| `maxBufferSize` | 10000 | When full, the oldest events are dropped (`marginly.droppedEvents` counts them) |
| `enforceBudgets` | true | Poll budget state and throw `BudgetExceeded` |
| `budgetPollMs` | 30000 | Budget-state poll interval |
| `openaiStreamUsage` | true | Ask OpenAI for usage on streamed chat completions (adds a final chunk with empty `choices`) |
| `onError` | none | Receives internal errors (network failures, dropped events) |
| `fetch` | global `fetch` | Custom fetch, e.g. for a proxy |

## Delivery

Events are buffered and sent in batches in the background. Failed sends are retried with the same
event ids (the server deduplicates), with a circuit breaker after repeated failures. Call
`await marginly.shutdown()` before your process exits (it flushes), or `await marginly.flush()`
at the end of a serverless invocation.
