# Architecture

```
 your app ── SDK (wrap client) ──► collector ─┐                     ┌──► Postgres (events, rollups, config)
           │                                  ├─► Redis queue ──► worker
           └── provider SDK ──► gateway ──────┘   (BullMQ)          └──► Redis (budget counters, caches)
                                  │  ▲
                                  ▼  │ reserve / settle (Redis Lua)
                          OpenAI / Anthropic / Gemini

 browser ──► web (Next.js): dashboard on APP_URL, admin console on ADMIN_HOST ──► Postgres / Redis
```

All TypeScript services run on Node 22 with `tsx`; one Docker image serves every service.

## Services

| Service | Role | State |
|---|---|---|
| `apps/collector` | `POST /v1/events` (auth, validate, rate-limit, enqueue) and `GET /v1/budget-state` (snapshot the SDK enforces from). Never touches tenant tables. | stateless |
| `apps/gateway` | Provider-compatible proxy. Authenticates the project key, reserves worst-case cost, forwards with the stored provider key, streams back, settles, enqueues the usage event. | stateless |
| `apps/worker` | Drains the ingest queue (one job = one transaction) and runs maintenance: alert dispatch (5 s), queue metrics (15 s), counter reconciliation (2 min), re-pricing unpriced events (1 h), partitions and retention (daily), weekly digest (Monday 08:00 UTC). | stateless |
| `apps/web` | Next.js 16 dashboard, server actions, CSV/JSON export, OAuth, admin console. | stateless |
| Postgres 16 | Source of truth. | durable |
| Redis 7 | Queue, budget counters, caches, rate limits, platform metrics. Rebuildable from Postgres except queued-but-unprocessed jobs. | AOF in compose |

## Ingest path

1. **SDK** buffers events in memory (cap 10,000, oldest dropped first) and flushes every 2 s or
   100 events. Every event carries a client-generated `event_id` (UUIDv7) and a client-fixed `ts`,
   so a retry is byte-identical. After 3 consecutive failures a circuit breaker backs off (up to
   60 s). Nothing the SDK does can throw into, or wait inside, the customer's LLM call.
2. **Collector** authenticates the key (process cache 10 s → Redis 60 s → `auth_project_key()`),
   validates with zod (unknown fields are stripped: there is no field that can carry prompt
   text), applies per-project and per-workspace rate limits and the monthly quota, rejects
   timestamps outside the accept window (7 days back, 1 hour ahead), and enqueues the batch.
   `202` means queued. Redis down means `503` (retryable), never a false accept.
3. **Worker**, in one transaction scoped to the workspace (`commitBatch`):
   price each event at its own timestamp → `INSERT ... ON CONFLICT DO NOTHING RETURNING` into
   `usage_events` (unique on `project_id, event_id, ts`) → fold only the rows actually inserted
   into `rollup_hourly` / `rollup_daily` upserts → upsert `entities` → write alerts to the outbox.
   Replaying a batch therefore changes nothing. After commit, best-effort: increment Redis budget
   counters, evaluate thresholds, run the loop detector. Failures after 5 attempts go to a
   dead-letter queue, which the admin console can replay.
4. **Reconciliation** (every 2 min) recomputes each budget window from the rollups and repairs the
   Redis counters with a compare-and-set, so a lost Redis, a crashed worker or a missed increment
   heals by itself; it also backfills threshold alerts the fast path missed.

Rollup dimensions: `total`, `user`, `org`, `feature`, `model` (`provider/model`), `user_feature`.
`''` is the untagged bucket. Dashboards read rollups only, never raw events.

## Money and pricing

Money is `bigint` micro-USD everywhere: in Postgres (`int8`), in Redis, on the wire (decimal
strings) and in TypeScript. No floats touch a balance. Cost per event is computed once, rounding
once per event. The price table is versioned by `effective_from`, so adding a price never rewrites
history; unknown models are stored with `cost_micro = NULL` and re-priced by the hourly job once a
price exists. Dated model ids (`gpt-4o-2024-08-06`) fall back to their base id.

## Budgets and enforcement

Redis keys per budget window (all UTC): `bc:` HASH subject → spent micro-USD, `bh:` SET of subjects
at ≥ 50% (drives the compact SDK snapshot), `br:` ZSET of gateway reservations. Only the ingest
pipeline writes spent counters.

| Mode | Mechanism | Guarantee |
|---|---|---|
| Gateway | Lua script atomically checks every applicable hard budget (spent + outstanding reservations + this request's worst case ≤ limit) and records the reservation, or refuses with `429 budget_exceeded`. After the response, the reservation is replaced by the real cost and held 60 s while the usage event travels the pipeline; a failed call releases it. Reservations expire after 10 min, so a crashed gateway cannot leak them. | Strict, bounded by estimation error |
| SDK | Polls `/v1/budget-state` (ETag, 30 s; 5 s once anything passes 80%), adds its own unsynced spend, and checks locally and synchronously before each call. | Best effort: overshoot ≤ (spend per staleness window) × processes, where the window is the poll interval + the collector's 3 s snapshot cache + pipeline lag. Measured: 5 processes at $0.50/s each against a $10 cap spent $12–15 (test bound $21.25). |

Fail-open is the default: if state cannot be fetched or Redis is down, calls proceed. A budget may
opt into fail-closed (hard caps only); then stale state (no successful sync for 3 poll intervals)
blocks with `reason: "state_unavailable"`. Overrides: allowlist (exempt), VIP (hard caps only
alert), temporary raise (with expiry), block (refuse now).

## Database roles and tenant isolation

| Role | Used by | Access |
|---|---|---|
| owner | migrations | everything |
| `marginly_app` | web, collector, gateway, worker pipeline | RLS on every tenant table (`workspace_id = app.workspace_id`); all tenant access goes through `withWorkspace()`, which sets that setting inside a transaction. Raw events are insert/select only. |
| `marginly_system` | worker maintenance jobs (reconcile, retention, re-pricing, digest) | `BYPASSRLS`, no update/delete on the audit log |
| `marginly_admin` | admin console | admin tables, price table, flags, announcements, audit log read. **No grants on tenant tables.** Cross-tenant reads and writes go through `SECURITY DEFINER` functions in `0003_admin.sql` that verify the acting admin and write the audit log. |

RLS is enabled (not forced): the owner role is trusted. Pre-tenant lookups (key auth, view-as
redemption) are narrow `SECURITY DEFINER` functions. The audit log is append-only by trigger
(update, delete and truncate raise). Tenant isolation is tested table by table and across every
dashboard query and export (`apps/web/test/tenant-isolation.test.ts`).

## Web app and admin console

- `proxy.ts` (Next 16's middleware) runs first on every request: the admin console answers only
  on `ADMIN_HOST` (with an optional IP allowlist) and that host serves nothing else; state-changing
  requests must come from the same origin (CSRF); view-as sessions may not make any non-GET request.
- Customer sessions: random token in an httpOnly cookie, stored hashed; argon2id passwords;
  optional Google/GitHub OAuth; roles owner/admin/member/viewer (viewer is read-only).
- Admin sessions: separate table and cookie (`mg_admin`, path `/admin`, host-only), argon2id
  password, rate-limited login, mandatory TOTP each session (secret wrapped by the KMS, codes
  single-use).
- View as customer: the admin mints a 30-minute token (audited); `/api/view-as/enter` sets a
  read-only cookie; every page view is audited by `redeem_view_as_token()`; a banner is always shown.

## Secrets

Project keys are shown once and stored as SHA-256. Provider keys (gateway mode) use envelope
encryption: a per-workspace AES-256-GCM data key, wrapped by the `Kms` interface
(`packages/shared/src/crypto.ts`; `LocalKms` uses `KMS_MASTER_KEY`). They are never returned
after saving, never logged (the logger also redacts key-like field names), and the gateway caches
decrypted keys only in process memory for 15 s. Webhook alerts are HMAC-signed and SSRF-checked.

## Observability

Every service exposes `/health`, `/ready` (checks Postgres and Redis) and Prometheus `/metrics`:
HTTP latency, ingest outcomes and errors, queue depth and lag, DLQ depth, worker failures, data
freshness, enforcement lag, counter drift and corrections, gateway overhead, alert deliveries.
Logs are one JSON object per line with a request id. The admin console's platform page reads
ingest p95, queue lag, DLQ depth and drift from Redis so it works across instances.

## Scaling notes

Designed for ~10M events/day (115/s average, 1,000/s bursts): the collector and gateway scale
horizontally; the worker scales by concurrency and replicas (batches commute: rollups are upserted
sums, counters are `HINCRBY`); `usage_events` is partitioned by day with retention dropping whole
partitions; the event store sits behind an interface (`packages/shared/src/event-store.ts`) so it
can move to a columnar store later.
