# marginly (Python)

Per-user LLM cost tracking and budget enforcement for OpenAI, Anthropic and Gemini.
Python 3.9+, standard library only. Sync and async clients, streaming included.

- **Never breaks your call.** If Marginly is slow, down or wrong, your LLM request still goes
  through unchanged. The only exception raised on purpose is `BudgetExceeded`, for hard caps you
  configured.
- **Metadata only.** Model, token counts, latency, status and your tags. Never prompts or responses.

## Install

```sh
pip install marginly
```

Not yet on PyPI for v0.1: install from this repo with `pip install /path/to/marginly/packages/sdk-python`.

## Quick start

```python
import os
from openai import OpenAI
from marginly import Marginly

marginly = Marginly(
    api_key=os.environ["MARGINLY_KEY"],                  # mk_live_... from the dashboard
    endpoint="https://collector.your-marginly.com",      # or set MARGINLY_ENDPOINT
)
client = marginly.wrap_openai(OpenAI())

# Tag every call made inside the block (contextvars: safe across threads and asyncio tasks).
with marginly.context(user_id="user_123", org_id="org_42", feature="chat"):
    client.chat.completions.create(model="gpt-4o-mini", messages=[{"role": "user", "content": "Hello"}])
```

Put `marginly.context(...)` in your request middleware so every call made while serving a
request is attributed to that customer. Nested contexts merge (inner values win).

### Anthropic and Gemini

```python
from anthropic import Anthropic
from google import genai

anthropic = marginly.wrap_anthropic(Anthropic())     # also AsyncAnthropic
gemini = marginly.wrap_gemini(genai.Client())        # models.generate_content[_stream]
```

`wrap_openai` works with `OpenAI` and `AsyncOpenAI`. Streams are recorded when they finish, fail
or are closed early. Each wrapper returns the same client object.

### Anything else: `track`

```python
marginly.track(provider="openai", model="gpt-4o", tokens_in=1200, tokens_out=300, latency_ms=840,
               user_id="user_123", feature="search")
```

Never raises, never blocks; tags from the current context fill in anything you leave out.

## Budgets

```python
from marginly import BudgetExceeded

try:
    with marginly.context(user_id=user.id):
        client.chat.completions.create(**params)
except BudgetExceeded as e:
    # e.reason: "budget_exceeded" | "blocked" | "state_unavailable"
    # e.budget_name, e.dimension, e.value, e.limit_micro_usd, e.reset_at
    return {"error": "Monthly AI limit reached", "reset_at": e.reset_at}
```

`marginly.check_budget()` runs the same check without making a call.

SDK enforcement is **best effort**: the snapshot refreshes every 30 s (5 s once anything is past
80%; the server caches it for up to 3 s) plus the SDK's own unsynced spend, so a burst across many
processes can overshoot a cap by about one poll interval (plus ~3 s) of spend per process. Use the gateway when a cap must be strict. Budgets
marked fail-closed raise with `reason="state_unavailable"` when the snapshot cannot be refreshed
for three poll intervals; all others fail open.

## Options

| Argument | Default | |
|---|---|---|
| `api_key` | required | Project key |
| `endpoint` | `MARGINLY_ENDPOINT` | Collector base URL |
| `flush_interval` | 2.0 s | Send buffered events at least this often |
| `max_batch_size` | 100 | Flush when this many events are buffered (max 1000) |
| `max_buffer_size` | 10000 | When full, the oldest events are dropped (`marginly.dropped_events`) |
| `enforce_budgets` | True | Poll budget state and raise `BudgetExceeded` |
| `budget_poll_interval` | 30.0 s | Budget-state poll interval |
| `openai_stream_usage` | True | Ask OpenAI for usage on streamed chat completions (adds a final chunk with empty `choices`) |
| `on_error` | None | Receives internal errors (network failures, dropped events) |
| `transport` | urllib | Custom HTTP transport `(method, url, headers, body) -> (status, headers, body)` |

## Delivery

A daemon thread sends buffered events in batches. Failed sends are retried with the same event
ids (the server deduplicates), with a circuit breaker after repeated failures. Call
`marginly.shutdown()` before exit (it flushes), or `marginly.flush()` at the end of a serverless
invocation.

## Tests

```sh
python -m unittest discover -s packages/sdk-python/tests -t packages/sdk-python
```
