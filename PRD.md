# Marginly — Product Requirements Document

**Version:** 0.1 (draft) · **Date:** 2026-11-16 · **Status:** For review, no code written yet
**Source:** Derived from "Marginly v0.1 — Master Build Spec". Where this PRD adds, narrows, or disagrees with the spec, it is marked **[PRD]**.

---

## 1. Summary

Marginly is an LLM cost and margin control platform for founders of AI SaaS products.

> **Know who costs you money. Stop them before the invoice.**

A founder connects their OpenAI / Anthropic / Gemini usage, tags each request with `user_id`, `org_id` and `feature`, sets per-customer budgets with soft and hard caps, and sees true gross margin per customer and per plan.

Free at launch. No payment flow.

## 2. Problem

AI SaaS companies pay per token but usually charge per seat or flat per month. This creates three problems the provider dashboards do not solve:

1. **No attribution.** The provider invoice shows spend per API key and model, not per customer or feature. Founders cannot say which customer cost what.
2. **No protection.** One abusive user, one runaway agent loop, or one bug can burn thousands of dollars before anyone notices. Provider-level spend limits are account-wide and blunt: they take down every customer at once.
3. **No margin view.** Without cost per customer next to revenue per customer, founders cannot tell which customers or plans lose money, and cannot price with confidence.

## 3. Target users

| Persona | Who | What they need |
|---|---|---|
| **Founder / CTO** (primary) | 1–30 person AI SaaS, $1k–$100k/month LLM spend, integrates the SDK themselves | Attribution in under 10 minutes, a cap that prevents a bad night, a margin number for pricing decisions |
| **Engineer** (integrator) | Adds the SDK or points traffic at the gateway | One-line integration, zero risk to production calls, clear typed errors |
| **Finance / ops** (viewer) | Reads dashboards, exports CSV | Margin per customer and plan, loss-makers list, exports |
| **Marginly operator** (internal) | Runs the platform | Admin console: tenant health, abuse signals, price table, safe support access |

## 4. Goals and success metrics

| Goal | Metric | Target |
|---|---|---|
| Fast time to value | Signup → first event received | Median < 10 minutes |
| Activation | Workspaces with a first event that create a first budget within 7 days | ≥ 40% |
| Trustworthy numbers | Marginly total vs provider invoice, for fully instrumented traffic on priced models | Within ±2% |
| Never the cause of an outage | Customer AI calls broken by a Marginly failure | 0 (fail-open by default) |
| Data freshness | Event sent → visible on dashboard | < 60 s p95 |
| Low overhead | SDK added latency / gateway added latency | < 5 ms p95 / < 40 ms p95 |
| Availability | Collector | 99.9% |

## 5. Non-goals

Marginly v0.1 does **not** do any of the following, and nothing in the build should drift toward them:

- Storing or viewing prompts or responses (metadata only, ever)
- Evals, prompt management, model routing, semantic caching
- Billing the customer's end users, or any payments
- Paid plans for Marginly itself (retention tiers exist as configuration only)

## 6. Product principles (hard invariants)

These apply to every component and are release-blocking if violated.

1. **Money is an integer.** `bigint` micro-USD (1 USD = 1,000,000). No floats anywhere in a money path.
2. **Raw events are append-only.** Rollups, counters and dashboards are derived and rebuildable from raw events.
3. **At-least-once delivery, idempotent writes.** Replaying any batch any number of times leaves totals unchanged.
4. **Fail-open.** A Marginly failure must never break the customer's AI call. Fail-closed is an explicit per-budget opt-in.
5. **Tenant isolation.** Every table carries `workspace_id`; Postgres Row-Level Security is enforced per request via `SET LOCAL app.workspace_id`. Tests prove no cross-tenant read on any endpoint.
6. **Order independence.** Cost increments are commutative. No ordered queues.
7. **Unknown model ⇒ cost NULL + "unpriced" flag.** Never silently $0.
8. **No prompt or response content** is stored, logged, or transmitted to Marginly.

## 7. Core user journey

This is the acceptance path for v0.1. Every step must work end to end.

1. Founder lands on the marketing site and plays with the demo dashboard (no signup).
2. Signs up (email + password, Google, or GitHub), which creates a workspace and a first project.
3. Onboarding wizard: pick provider → pick mode (SDK or Gateway) → copy a pre-filled snippet (JS, Python, curl).
4. "Waiting for first event" page celebrates when the first event lands.
5. Overview dashboard shows spend, top users, top features, and an "untagged spend" banner if tags are missing.
6. Founder creates a budget in the plain-language rule builder and sees "would have affected N users in the last 30 days".
7. A user crosses the threshold: soft cap sends alerts at 50/80/100%; hard cap blocks (typed `BudgetExceeded` in the SDK, HTTP 429 in the gateway).
8. Founder adds plans and revenue (manual or CSV) and sees margin per customer, plan and feature, with a loss-makers list.

## 8. Functional requirements

Priority: **P0** = required for the phase to be done; **P1** = required for v0.1 but can land at the end of its phase.

### Phase 1 — Foundation and ingestion

| ID | Requirement | Pri |
|---|---|---|
| F1.1 | **Marketing site:** hero with animated cost ticker; connect / see / protect explainer; interactive demo dashboard on sample data without signup; pricing teaser ("free at launch"); footer. Dark default, light option. | P0 |
| F1.2 | **Auth:** email + password (argon2), Google, GitHub; secure sessions; CSRF protection. | P0 |
| F1.3 | **Workspaces, members, projects** (env: `prod` \| `staging`), **project keys**: shown once, stored as sha256 hash + display prefix, rotatable. | P0 |
| F1.4 | **Onboarding wizard** as in journey steps 3–4. First-event detection via SSE or polling. | P0 |
| F1.5 | **Collector `POST /v1/events`:** hashed-key auth with Redis-cached lookup, zod validation, body-size cap, per-project rate limit, enqueue, return 202. Stateless. | P0 |
| F1.6 | **Worker pipeline**, one DB transaction per batch: (a) price each event from the price table at the event timestamp; (b) `INSERT … ON CONFLICT DO NOTHING RETURNING`; (c) aggregate only the actually inserted rows into rollup upserts; (d) write alerts to `alert_outbox` in the same transaction. After commit: increment Redis counters, evaluate budgets and detectors. Retries with backoff, then dead-letter queue. | P0 |
| F1.7 | **Price table** seeded with current major OpenAI / Anthropic / Gemini models, each marked "verify before production"; admin-editable; a backfill job re-prices unpriced events when a price is added. | P0 |
| F1.8 | **SDKs (JS/TS and Python)** with one-line wrappers for OpenAI, Anthropic, Gemini: async batching (flush ~2 s or 100 events); bounded in-memory buffer that drops oldest on overflow; circuit breaker with backoff; never blocks or throws on Marginly failure; handles streaming, errors and retries; client-generated UUIDv7 `event_id`; tags through a simple context API (`user_id`, `org_id`, `feature`). | P0 |
| F1.9 | **Dashboards** (read rollups only): Overview (spend today / month, projected month-end, top 5 users and features, alert feed), Users list + detail, Features, Connections (key health, last event, snippets), "untagged spend" banner. | P0 |

### Phase 2 — Guardrails

| ID | Requirement | Pri |
|---|---|---|
| F2.1 | **Budgets:** scope (user \| org \| plan \| feature \| project) × window (day \| month) × threshold × action (soft \| hard) × failure mode (open \| closed). Plain-language rule builder with live "would have affected N users in the last 30 days". | P0 |
| F2.2 | **Redis counters:** integer micro-USD, keyed by budget + window start, TTL = window + margin. A reconciliation job compares counters to Postgres rollups every few minutes and corrects drift; counters rebuild from rollups if Redis is lost. | P0 |
| F2.3 | **`GET /v1/budget-state`:** compact snapshot with ETag. The SDK caches it, adds its own local spend between syncs, shortens its poll interval once a budget passes ~80%, and throws typed `BudgetExceeded` on breach. Stale or unreachable ⇒ fail-open unless the budget is fail-closed. | P0 |
| F2.4 | **Soft-cap alerts** at 50 / 80 / 100% via email, Slack, and signed generic webhook. Dispatcher reads `alert_outbox` with dedupe keys, cooldowns, retries. Webhooks: SSRF protection (block private ranges), timeouts, HMAC signatures. | P0 |
| F2.5 | **Runaway-loop detector:** per-tag per-minute buckets in Redis; triggers when spend or request rate exceeds N × the trailing 7-day baseline (from hourly rollups) **and** an absolute floor. Actions: alert, optional auto-block with expiry; unblock from the UI. | P0 |
| F2.6 | **Per-user overrides:** allowlist, VIP, temporary raise with expiry. | P1 |
| F2.7 | **Gemini fully supported** across SDK wrappers and pricing. | P0 |
| F2.8 | **Weekly digest email.** | P1 |

### Phase 3 — Margins and gateway

| ID | Requirement | Pri |
|---|---|---|
| F3.1 | **Revenue mapping:** plans, per-user / per-org plan assignment, manual entry and CSV upload. Stripe sync is an interface stub only. | P0 |
| F3.2 | **Margin views:** per customer, plan and feature; loss-makers list; cost vs revenue scatter; cost per active user. Missing revenue shows "add revenue to see margin", never a fake margin. | P0 |
| F3.3 | **CSV export** on every table. | P0 |
| F3.4 | **Gateway:** provider-compatible proxy for OpenAI / Anthropic / Gemini with streaming passthrough; emits usage events into the same pipeline. Provider keys are envelope-encrypted (per-workspace data key wrapped by a KMS interface; local dev adapter), never returned after save, never logged. | P0 |
| F3.5 | **Gateway hard cap = reserve-then-settle:** a Redis Lua script atomically reserves worst-case cost (estimated input + `max_tokens` × output rate) before forwarding, then settles the real cost after the response. Over budget ⇒ HTTP 429 `BudgetExceeded` with budget id and reset time. | P0 |
| F3.6 | **Provider usage sync** (read-only) as an interface stub, with a reconciliation UI skeleton ("Marginly total vs provider invoice"). | P1 |

### Phase 4 — Admin console (internal)

| ID | Requirement | Pri |
|---|---|---|
| F4.1 | **Isolation:** separate route group on its own subdomain config, separate session cookie, mandatory TOTP, optional IP allowlist, distinct DB role. Cross-tenant reads only through explicit audited functions; RLS is never disabled globally. | P0 |
| F4.2 | **Workspace / user search** and workspace detail: events/day, last event, error rate, budgets triggered, keys, projects, plan / quota. | P0 |
| F4.3 | **Actions:** suspend / unsuspend, disable keys, set ingest quota, extend trial. | P0 |
| F4.4 | **View as customer:** short-lived read-only token; middleware rejects writes; persistent banner; every use audited. | P0 |
| F4.5 | **Platform health:** ingest p95, queue lag, DLQ depth with replay, DB size, counter drift. | P0 |
| F4.6 | **Abuse signals:** ingest spikes, disposable-email signups, shared-key patterns. | P1 |
| F4.7 | **Growth:** signups, activation funnel (signup → first event → first budget), weekly active workspaces, events/day. | P1 |
| F4.8 | **Price table editor, feature flags, broadcast banner.** | P0 |
| F4.9 | **Append-only audit log** of every admin action. Per-workspace ingest rate limits and free-tier quotas. | P0 |

## 9. Enforcement semantics **[PRD]**

The spec asks for hard caps in both SDK and gateway mode. They are not equally strong, and the product must say so honestly in the UI and docs.

| Mode | Mechanism | Guarantee |
|---|---|---|
| **Gateway** | Atomic reserve-then-settle in Redis before the request is forwarded | Strict. Overshoot is bounded by reservation error only (requests without `max_tokens` reserve against the model's maximum output). |
| **SDK** | Cached budget snapshot + local spend, polled | Best-effort. Overshoot is bounded by roughly *(spend per poll interval) × (number of SDK processes)*. The bound is documented and asserted in the concurrency test. |

Other decisions:

- **Budget windows are UTC** (day = UTC day, month = UTC calendar month). Per-workspace timezones are out of scope for v0.1.
- **Fail-closed** applies only when the budget explicitly opts in; then an unreachable Marginly blocks the call with a typed error.
- **Unpriced events do not count toward budgets** (cost is NULL). The UI flags unpriced spend prominently so this gap is visible, and the backfill job applies the cost to counters once a price exists.
- **Event timestamps are client-fixed** so retries dedupe into the same partition. The collector rejects timestamps outside an accept window (proposed: older than retention, or more than 1 hour in the future) so a bad client clock cannot create arbitrary partitions.

## 10. Data model (summary)

**Tables:** `workspaces`, `workspace_members`, `projects`, `project_keys`, `provider_connections`, `usage_events`, `entities`, `plans`, `entity_plans`, `revenue`, `budgets`, `budget_overrides`, `alerts`, `alert_outbox`, `price_table`, `rollup_hourly`, `rollup_daily`, `audit_log`, `admin_users`, `feature_flags`, `announcements`.

**`usage_events`** — partitioned by day on `ts`.
Columns: `project_id`, `workspace_id`, `event_id` (client UUIDv7), `ts`, `provider`, `model`, `tokens_in`, `tokens_out`, `tokens_cached`, `cost_micro` (nullable), `priced`, `latency_ms`, `status`, `user_id`, `org_id`, `feature`, `tags` (jsonb).
- Unique `(project_id, event_id, ts)`; indexes `(project_id, ts)`, `(project_id, user_id, ts)`, BRIN on `ts`.
- Retention job drops whole partitions (default 30 days free / 90 days paid, configurable).

**`rollup_hourly` / `rollup_daily`** — keyed by `(project_id, dimension, dimension_value, bucket)` with `cost_micro`, tokens, requests, errors. Upsert-add on conflict.

**`price_table`** — provider, model, input / output / cached rates per 1M tokens in micro-USD, `effective_from`. Cost uses the row effective at the event timestamp.

## 11. System overview

```
SDK (JS / Python) ──┐
                    ├─► collector ─► queue ─► worker ─► Postgres (events, rollups, outbox)
gateway (proxy) ────┘      │                    │
        │                  │                    └─► Redis (counters, loop buckets)
        └─ reserve/settle ─┴─ budget-state ◄────────┘
                                                web (marketing, app, read API, /admin)
```

| Component | Responsibility |
|---|---|
| `apps/web` | Marketing site, product app, read API, admin console |
| `apps/collector` | `POST /v1/events`, `GET /v1/budget-state` |
| `apps/gateway` | Optional provider-compatible proxy with strict caps |
| `apps/worker` | Queue consumers, rollups, detectors, alert dispatcher, cron jobs |
| `packages/shared` | Types, pricing engine, money utils, zod schemas |
| `packages/sdk-js`, `packages/sdk-python` | Client SDKs |

**Stack:** Next.js (App Router), TypeScript strict, Tailwind, shadcn/ui, Recharts; Postgres + Drizzle + SQL migrations; Redis; BullMQ; Docker Compose for local dev.

## 12. Non-functional requirements

**Security**
- Hashed project keys; envelope-encrypted provider keys; argon2 passwords; TOTP for admins
- zod validation on all inputs; CSRF protection; rate limits on every public endpoint
- Secrets only via environment; dependency audit in CI
- Workspace data export and deletion endpoints

**Observability**
- Prometheus-style `/metrics` on every service: ingest latency and error rate, queue lag, worker failures, DLQ depth, enforcement lag, counter drift
- Structured JSON logs with request ids; health and readiness endpoints

**Scale (design for, then verify)**
- 1,000 workspaces; 10M events/day (~115/s average, 1,000/s burst)
- Batch inserts of 500–1,000 rows; dashboards read rollups, never raw scans
- Event store sits behind an interface so it can be swapped later (e.g. ClickHouse)

**Design**
- Calm, precise, financial-grade (Linear / Stripe feel); dark default plus light
- Sidebar: Overview, Users, Features, Budgets, Margins, Connections, Settings. Top bar: project / env switcher and date range
- One "money" accent plus a distinct warning color for caps and alerts; tabular numerals for all currency
- Subtle motion on number changes and the first-event celebration
- Empty states show sample data and the next action
- WCAG AA, keyboard navigable, charts never rely on color alone, fully responsive

## 13. Testing and quality bar

| Type | Must prove |
|---|---|
| Unit | Pricing engine, money utils, budget windows, loop detector, rollup logic, reserve/settle script |
| Integration | ingest → price → insert → rollup → counters → budget → alert → dispatch, end to end |
| Idempotency | Replaying the same batch N times leaves totals unchanged |
| Tenant isolation | Automated cross-workspace access attempts on every endpoint all fail |
| Concurrency | Parallel requests against a nearly exhausted budget stay within the documented overshoot bound |
| Chaos | With Redis / Postgres / collector stopped in turn, the SDK fails open and counters reconcile after recovery |
| Load | k6 sustaining 1,000 events/s on `/v1/events`; p95 and error rate reported |
| Seed | 30 days of realistic data for 200 users (some abusive, some unprofitable) so every dashboard is demoable |

## 14. Release criteria

v0.1 is done when all of the following hold:

- `docker compose up` brings up the full stack; setup from the README takes under 10 minutes
- The core journey (section 7) works end to end: signup → snippet → first event → first budget → hard cap triggers → margin view populated
- Admin console is usable with TOTP
- All tests pass; the load test report is included
- Docs shipped: `README`, `ARCHITECTURE.md`, `ASSUMPTIONS.md`, `KNOWN_LIMITS.md`, SDK READMEs
- One git commit per phase; the app runs after each phase

**Intentional stubs** (behind interfaces, listed in `KNOWN_LIMITS.md`): Stripe revenue sync, provider usage sync, production KMS adapter.

## 15. Risks **[PRD]**

| Risk | Impact | Mitigation |
|---|---|---|
| **Scope.** Four phases, six deployables and two SDKs is large for a v0.1. | Late or shallow delivery | Phases are independently shippable. If time runs short, cut in this order: abuse signals and growth charts (F4.6, F4.7), reconciliation skeleton (F3.6), weekly digest (F2.8). Never cut the invariants in section 6. |
| **Stale prices.** Provider prices change; the seed table is a snapshot. | Wrong costs, lost trust | Seeded rows marked "verify before production"; effective-dated prices; unpriced flag; admin editor; backfill job. |
| **SDK hard caps oversold.** Users assume strict enforcement. | Overshoot surprises | Section 9 wording in the UI and docs; recommend gateway mode for strict caps. |
| **Gateway is in the request path.** A gateway outage is a customer outage, which fail-open cannot fully cover. | Breaks the "never the cause" goal | Gateway is optional; fail-open on Redis loss; <40 ms p95 target; documented as the higher-trust mode. |
| **Provider API drift.** Wrappers and the proxy track three moving provider APIs, including streaming usage formats. | Missing or wrong token counts | Wrappers read usage from provider responses only; unknown shapes produce an unpriced event rather than a guess. |
| **Trust in tagging.** Margin is only as good as `user_id` / `org_id` coverage. | Misleading margins | "Untagged spend" banner; onboarding snippets include tags by default. |

## 16. Open questions

1. **Workspace timezones for budget windows** — UTC only in v0.1 (assumed). Is a per-workspace timezone needed soon after?
2. **Free-tier quota numbers** — the spec requires quotas but gives no values. Proposed default: 1M events/month per workspace, admin-adjustable.
3. **Revenue period granularity** — monthly only (assumed), matching the month budget window.
4. **Email provider for alerts and digest** — SMTP via environment config (assumed), with a local mail catcher in Docker Compose.
5. **Admin subdomain in local dev** — `admin.localhost` (assumed).
