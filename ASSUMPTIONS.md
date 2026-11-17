# Assumptions

Decisions the spec left open, and the choice made. Each is easy to revisit; the file that owns
the decision is named where it is not obvious.

## Product

- **Customer = end user or org.** Users are tagged with `user_id`, orgs with `org_id`. Margins are
  shown per org only when orgs carry plans or revenue; otherwise per user (`marginKind()` in
  `apps/web/lib/server/queries.ts`). Either can be picked on the Margins page.
- **Revenue for a customer in a month** is the explicit revenue row for that month if one exists
  (manual, CSV, later Stripe), otherwise the price of the plan the customer is assigned to.
  Customers with neither show "add revenue to see margin", never a guessed margin.
- **Plan prices are monthly.** Annual plans should be entered as their monthly equivalent.
- **Budget windows are UTC** calendar days and months. Per-workspace time zones are out of scope.
- **Soft caps alert at 50, 80 and 100%**, once per subject per window per threshold.
- **Hard caps** block the next call once the limit is reached (SDK) or once the next call's worst
  case would not fit (gateway). A request already in flight is never interrupted.
- **Unpriced events** (model not in the price table) are stored with a NULL cost, do not count
  toward budgets, are flagged in the UI, and are re-priced hourly once a price is added.
- **Runaway-loop detector** fires when a user or feature's spend or request count in one minute
  exceeds 10× its trailing 7-day per-minute average *and* an absolute floor ($1/min or 120
  requests/min by default). Auto-block is off by default. All of it is configurable per project.
- **Free tier** = 1,000,000 events/month per workspace and 2,000 events/s per project, 14-day
  trial on signup. Admins can change both per workspace.
- **Retention:** raw events 30 days by default (max 90, `RETENTION_DAYS_MAX`); rollups are kept.
- **Ingest accept window:** 7 days back to 1 hour ahead (`INGEST_ACCEPT_DAYS_BACK`), so a bad
  client clock cannot create arbitrary partitions and retries land in the same partition.

## Pricing data

- Seed prices (`packages/shared/migrations/0002_seed_prices.sql`) are a snapshot taken when the
  file was written and are all marked **unverified**. Verify them against each provider's pricing
  page (admin console → Prices) before relying on the numbers.
- One rate per model: no long-context tiers, batch discounts or regional pricing. Cache writes are
  billed at the normal input rate; cache reads at the cached rate (Anthropic seed rows assume 10%
  of input).
- Gemini "thinking" tokens are counted as output.

## Engineering

- **Money:** `bigint` micro-USD (1 USD = 1,000,000). Rounding happens once per event, half up.
- **Delivery is at-least-once** end to end; the database deduplicates on `(project_id, event_id, ts)`.
- **Fail-open by default** everywhere a Marginly failure could reach the customer's request path.
- **Redis is not a source of truth.** Losing it loses only queued-but-unprocessed jobs (the SDK
  retries those it has not had acknowledged) and short-lived caches; counters are rebuilt from
  Postgres within one reconciliation cycle.
- **One collector request = one queue job = one worker transaction**, always for a single project.
- **Gateway worst-case estimate:** input tokens ≈ request body bytes ÷ 3; output = the request's
  `max_tokens` / `max_completion_tokens` / `max_output_tokens` / `maxOutputTokens`, or 16,384
  (`GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS`) when unset.
- **Gateway streaming (OpenAI chat):** the gateway sets `stream_options.include_usage = true` so
  usage is reported; clients receive one extra final chunk with empty `choices`, as documented by
  OpenAI. The JS and Python SDKs do the same (`openaiStreamUsage`, on by default).
- **Admin console** shares the Next.js app but not its sessions, cookies, host or DB role.
- **UI components** are hand-written in the shadcn style on native elements (no Radix), to keep
  the dependency surface small.
