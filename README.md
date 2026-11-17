# Marginly

LLM cost and margin control for AI SaaS. Marginly shows what every end user, org and feature
costs you in OpenAI / Anthropic / Gemini spend, caps it before the invoice arrives, and puts
that cost next to revenue so you know your real gross margin per customer.

- **Track:** wrap your provider client with the SDK (one line) or point it at the gateway. Only
  metadata is sent: model, token counts, latency, status and your tags. Never prompts or responses.
- **Cap:** soft caps alert at 50 / 80 / 100%; hard caps stop the call. Per user, org, plan,
  feature or project, per UTC day or month. Overrides (allowlist, VIP, temporary raise, block)
  and a runaway-loop detector.
- **Margins:** plans, revenue (manual or CSV), margin per customer / plan / feature, loss-makers.

Docs: [ARCHITECTURE.md](ARCHITECTURE.md) · [ASSUMPTIONS.md](ASSUMPTIONS.md) ·
[KNOWN_LIMITS.md](KNOWN_LIMITS.md) · [JS SDK](packages/sdk-js/README.md) ·
[Python SDK](packages/sdk-python/README.md) · [PRD.md](PRD.md)

## Quick start (Docker)

Needs Docker with Compose v2.

```sh
cp .env.example .env              # dev defaults; fine as-is for local use
docker compose up --build -d      # postgres, redis, mailpit, migrate, web, collector, gateway, worker
docker compose run --rm worker npm run db:seed     # optional: 30 days of demo data
docker compose run --rm worker npm run admin:create -- you@example.com   # optional: admin console user
```

| Service | URL |
|---|---|
| Dashboard | http://localhost:3000 (demo login after seeding: `demo@marginly.dev` / `marginly-demo`) |
| Admin console | http://admin.localhost:3000 |
| Collector (SDK endpoint) | http://localhost:4001 |
| Gateway | http://localhost:4002 |
| Mailpit (all outgoing email) | http://localhost:8025 |

`*.localhost` resolves to your machine in current browsers. If `admin.localhost` does not, add
`127.0.0.1 admin.localhost` to your hosts file.

## Quick start (without Docker)

Needs Node 22+, PostgreSQL 16+, and Python 3.9+ for the Python SDK tests.

```sh
npm install
cp .env.example .env          # point DATABASE_URL_OWNER at a superuser or a role that can create roles
npm run dev:infra             # local Redis (keep it running)
npm run db:migrate            # creates the three service roles and applies migrations
npm run db:seed               # optional demo data
npm run dev:web               # http://localhost:3000
npm run dev:collector         # http://localhost:4001
npm run dev:worker            # background jobs: alerts, reconciliation, retention
npm run dev:gateway           # optional, http://localhost:4002
```

The migration runner creates `marginly_app`, `marginly_system` and `marginly_admin` with the
passwords from the `DATABASE_URL*` variables. See ARCHITECTURE.md for what each role may do.

## Your first ten minutes

1. Sign up at http://localhost:3000. The onboarding wizard creates a project key (`mk_live_...`).
2. Pick a provider and a mode and copy the snippet:
   - **SDK** (recommended): `marginly.wrapOpenAI(new OpenAI())`, then tag calls with
     `withContext({ userId, orgId, feature })`.
   - **Gateway:** set the client's base URL to `http://localhost:4002/openai/v1` (or `/anthropic`,
     `/gemini`) and its API key to the Marginly key. Save your provider key on the Connections page.
3. Make one call. The dashboard shows it within seconds.
4. Budgets → add a soft cap per user. Switch it to a hard cap when the numbers look right.
5. Margins → add your plans and assign customers (or upload revenue as CSV).

## Admin console

Internal only. It answers on `ADMIN_HOST` and nowhere else, uses its own session cookie and
requires TOTP on every sign-in.

```sh
npm run admin:create -- you@example.com            # prints a generated password once
ADMIN_PASSWORD='...' npm run admin:create -- you@example.com
npm run admin:create -- you@example.com --reset    # new password, re-enroll TOTP, end sessions
```

Sign in at `http://<ADMIN_HOST>/admin`; the first sign-in shows the key to add to an
authenticator app. Set `ADMIN_IP_ALLOWLIST` in production.

## Commands

| | |
|---|---|
| `npm test` | Unit + integration tests. Needs Postgres (uses `<db>_test`, dropped and re-migrated each run); starts its own Redis unless `TEST_REDIS_URL` is set. |
| `npm run test:py` | Python SDK tests (standard library only) |
| `npm run lint` / `npm run typecheck` | ESLint / TypeScript |
| `npm run db:migrate` | Apply SQL migrations in `packages/shared/migrations` |
| `npm run db:seed -- --reset` | Recreate the demo workspace |
| `npm run admin:create -- <email>` | Create or reset an admin |
| `make loadtest KEY=mk_live_...` | k6 load test against a running collector (below) |

## Load test

```sh
k6 run -e MARGINLY_KEY=mk_live_... loadtest/ingest.js
k6 run -e MARGINLY_KEY=mk_live_... -e EVENTS_PER_SEC=1000 -e DURATION=5m --summary-export=loadtest/report.json loadtest/ingest.js
```

Defaults to 1,000 events/s (100 requests/s of 10 events) for 5 minutes, with thresholds of p95
< 100 ms, p99 < 250 ms and < 1% errors. Raise the test workspace's monthly quota first (admin
console → workspace → limits); the free-tier default is 1,000,000 events per month.
No load-test report is included yet: see KNOWN_LIMITS.md.

## Repository layout

```
apps/web          Next.js 16 dashboard, admin console (/admin) and web APIs
apps/collector    Hono ingest API: POST /v1/events, GET /v1/budget-state
apps/gateway      Provider-compatible proxy with strict hard caps
apps/worker       BullMQ worker: ingest pipeline, alerts, reconciliation, retention, digest
packages/shared   Money, pricing, budgets, Redis scripts, DB client, migrations
packages/sdk-js   @marginly/sdk (zero dependencies)
packages/sdk-python  marginly (standard library only)
loadtest          k6 script
```

## Configuration

Every variable is listed with a comment in [.env.example](.env.example). In production, set at
least: real passwords in the four `DATABASE_URL*` URLs, a fresh `KMS_MASTER_KEY`
(`openssl rand -base64 32`, or swap in a real KMS adapter), `APP_URL`, `ADMIN_HOST`,
`COLLECTOR_PUBLIC_URL`, `GATEWAY_PUBLIC_URL`, `SMTP_URL` and `ADMIN_IP_ALLOWLIST`, and leave
`ALLOW_PRIVATE_WEBHOOKS` unset.
