# Known limits (v0.1)

What is deliberately missing, simplified or unverified. Code shortcuts with a known ceiling are
also marked inline with a `ponytail:` comment naming the upgrade path.

## Intentional stubs

| Stub | Where | What exists |
|---|---|---|
| Stripe revenue sync | `packages/shared/src/integrations.ts` (`stripeRevenueSync`) | Interface only; it throws. Revenue comes from plans, manual entry and CSV upload. |
| Provider usage sync | same file (`providerUsageSync`) | Interface returning "not connected". The Margins page shows a reconciliation table (Marginly total vs provider invoice) that fills in once implemented. |
| Production KMS | `packages/shared/src/crypto.ts` (`Kms`, `LocalKms`) | `LocalKms` wraps data keys with `KMS_MASTER_KEY` from the environment. Implement `wrapKey` / `unwrapKey` against AWS KMS, GCP KMS or Vault for production. |

## Not verified on the build machine

- **`docker compose up` has not been run.** The development machine had no Docker. The compose
  file, Dockerfile and CI workflow are written to work, but the release criterion "setup from the
  README in under 10 minutes" is unproven.
- **No load-test report.** `loadtest/ingest.js` (k6) is written but k6 was not available, so the
  1,000 events/s target is not yet measured. Run it as described in the README and commit the
  `--summary-export` output.
- **No browser-driven UI check.** Pages and forms were exercised over HTTP (server-rendered HTML
  and no-JS form posts), not in a real browser; visual layout, client-side interactions and
  accessibility (keyboard paths, contrast) still need a manual pass.
- **Seed prices are unverified** snapshots; see ASSUMPTIONS.md.

## Enforcement

- **SDK hard caps are best effort.** Each process can spend unseen for one staleness window
  (poll interval + 3 s snapshot cache + pipeline lag), so overshoot is bounded by that spend ×
  the number of processes. Asserted in `apps/collector/test/chaos.test.ts` (5 processes, $10 cap:
  measured $12–15, bound $21.25). Use the gateway when a cap must be strict.
- **Gateway worst-case estimate is crude:** input tokens = body bytes ÷ 3, so base64 images are
  heavily over-reserved; requests without an output limit reserve 16,384 output tokens rather
  than the model's real maximum (there is no per-model limits table). Near a cap this can refuse
  a request that would have fit.
- **Gateway usage recording has no local spool.** Each call enqueues one job after the response;
  if Redis is down at that moment the usage event is logged as lost. The settled reservation still
  expires correctly.
- **The gateway does not apply the ingest rate limit or monthly event quota** (the collector
  does). It is bounded by budgets only.
- **Non-JSON gateway responses** (audio, files) are recorded with zero tokens.
- **Budget windows are UTC only.** No per-workspace time zone.
- **Pricing model:** one rate per model; no long-context tiers, batch discounts or regional
  pricing; cache writes billed at the input rate.

## Admin console

- **No "shared key" abuse signal.** The collector stores no source IPs (privacy), so one key used
  from many places cannot be detected. Abuse signals are ingest spikes, disposable-email signups
  and signup clusters by email domain.
- **Admins are managed by script only** (`npm run admin:create`); there is no admin-user UI, no
  roles within the admin team, and no WebAuthn (TOTP only).
- **Ingest p95** on the platform page is bucketed (≤ 5, 10, 25, 50, 100, 250, 500, 1000 ms), not exact.
- **Feature flags are global** (no per-workspace targeting) and nothing reads them yet; use
  `flagOn()` in `apps/web/lib/server/flags.ts`.

## Product

- No Stripe billing for Marginly itself: `plan_tier` and trials are set by admins.
- No SSO/SAML and no way to invite teammates from the UI yet (membership roles exist in the schema).
- Revenue CSV import is all-or-nothing per file (max 10,000 rows, 2 MB) and has no column mapping.
- Margins are monthly only; no daily revenue or proration.
- Alerts go to email, Slack incoming webhooks and signed generic webhooks; no PagerDuty or Teams.
