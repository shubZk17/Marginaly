/**
 * Demo seed: 30 days of realistic usage for 200 users, so every dashboard has something to show.
 *
 *   npm run db:seed            # creates the demo workspace (fails if it already exists)
 *   npm run db:seed -- --reset # deletes the demo workspace first
 *
 * Login: demo@marginly.dev / marginly-demo
 *
 * The data goes through the same transactional pipeline as live traffic (commitBatch), then
 * the reconciliation job builds Redis counters and budget alerts from the rollups. This is the
 * only place in the codebase that fabricates data.
 */
import { hash } from "@node-rs/argon2";
import { uuidv7, type UsageEvent } from "@marginly/shared";
import { generateProjectKey, kmsFromEnv, newWrappedDek } from "@marginly/shared/crypto";
import { rows, sql } from "@marginly/shared/db/client";
import { loadDotEnv } from "@marginly/shared/env";
import { closeWorkerContext, createWorkerContext } from "./context";
import { reconcileCounters } from "./jobs/reconcile";
import { commitBatch } from "./pipeline";

loadDotEnv();

const DEMO_EMAIL = "demo@marginly.dev";
const DEMO_PASSWORD = "marginly-demo";
const DAYS = 30;
const USERS = 200;

// mulberry32: deterministic, so two seeds of the same day look alike.
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261116);
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const between = (lo: number, hi: number) => lo + rand() * (hi - lo);

interface FeatureSpec {
  name: string;
  weight: number;
  models: readonly (readonly [string, string])[];
  in: readonly [number, number];
  out: readonly [number, number];
}

const FEATURES: readonly FeatureSpec[] = [
  { name: "chat", weight: 50, models: [["openai", "gpt-4o-mini"], ["anthropic", "claude-haiku-4-5"], ["gemini", "gemini-2.5-flash"]], in: [400, 3_000], out: [100, 900] },
  { name: "autocomplete", weight: 25, models: [["openai", "gpt-4.1-nano"], ["gemini", "gemini-2.5-flash-lite"]], in: [200, 1_200], out: [10, 80] },
  { name: "summarize", weight: 12, models: [["openai", "gpt-4o"], ["anthropic", "claude-sonnet-4-6"]], in: [3_000, 30_000], out: [200, 1_200] },
  { name: "semantic-search", weight: 8, models: [["gemini", "gemini-2.5-flash"], ["openai", "gpt-4.1-mini"]], in: [800, 6_000], out: [50, 400] },
  { name: "agent-research", weight: 5, models: [["anthropic", "claude-sonnet-4-6"], ["openai", "gpt-4o"], ["anthropic", "claude-opus-4-8"]], in: [8_000, 90_000], out: [800, 6_000] },
];
const FEATURE_TOTAL = FEATURES.reduce((a, f) => a + f.weight, 0);

function pickFeature(agentBias: number): FeatureSpec {
  if (rand() < agentBias) return FEATURES[4]!;
  let r = rand() * FEATURE_TOTAL;
  for (const f of FEATURES) {
    r -= f.weight;
    if (r <= 0) return f;
  }
  return FEATURES[0]!;
}

interface Persona {
  id: string;
  org: string;
  plan: "Free" | "Pro" | "Team";
  /** Average events per day. */
  rate: number;
  agentBias: number;
  /** Day index (0 = oldest) from which usage is multiplied: the runaway accounts. */
  spikeFrom: number | null;
  spikeFactor: number;
}

function buildPersonas(): Persona[] {
  const out: Persona[] = [];
  for (let i = 0; i < USERS; i++) {
    const plan = i % 10 < 5 ? "Free" : i % 10 < 9 ? "Pro" : "Team";
    const persona: Persona = {
      id: `user_${String(i + 1).padStart(3, "0")}`,
      org: `org_${String(Math.floor(i / 5) + 1).padStart(2, "0")}`,
      plan,
      rate: plan === "Free" ? between(2, 10) : plan === "Pro" ? between(8, 40) : between(20, 70),
      agentBias: 0,
      spikeFrom: null,
      spikeFactor: 1,
    };
    // Abusive: a handful of accounts far above everyone else.
    if (i === 6) Object.assign(persona, { rate: 420, agentBias: 0.35 });              // Pro user hammering the agent all month
    if (i === 23) Object.assign(persona, { rate: 60, agentBias: 0.5, spikeFrom: 26, spikeFactor: 9 }); // runaway loop in the last days
    if (i === 40) Object.assign(persona, { rate: 260, agentBias: 0.1 });              // Free user scraping through chat
    if (i === 119) Object.assign(persona, { rate: 180, agentBias: 0.25 });            // Team seat doing bulk research
    // Unprofitable: ordinary-looking Pro users whose feature mix costs more than $29/month.
    if (i % 17 === 3 && plan === "Pro") Object.assign(persona, { rate: between(50, 90), agentBias: 0.18 });
    out.push(persona);
  }
  return out;
}

async function main(): Promise<void> {
  const reset = process.argv.includes("--reset");
  const ctx = createWorkerContext();
  const { system } = ctx;
  try {
    const [existing] = await rows<{ id: string }>(system.db, sql`select id from users where email = ${DEMO_EMAIL}`);
    if (existing) {
      if (!reset) {
        console.error(`Demo data already exists (${DEMO_EMAIL}). Re-run with --reset to rebuild it.`);
        process.exitCode = 1;
        return;
      }
      const workspaces = await rows<{ workspace_id: string }>(system.db, sql`select workspace_id from workspace_members where user_id = ${existing.id}`);
      for (const w of workspaces) {
        await system.db.execute(sql`delete from usage_events where workspace_id = ${w.workspace_id}`);
        await system.db.execute(sql`delete from rollup_hourly where workspace_id = ${w.workspace_id}`);
        await system.db.execute(sql`delete from rollup_daily where workspace_id = ${w.workspace_id}`);
        await system.db.execute(sql`delete from workspaces where id = ${w.workspace_id}`);
      }
      await system.db.execute(sql`delete from users where id = ${existing.id}`);
      console.log("removed previous demo data");
    }

    const now = new Date();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    await system.db.execute(sql`select ensure_usage_partitions(${new Date(today - DAYS * 86_400_000).toISOString().slice(0, 10)}::date, ${new Date(today + 2 * 86_400_000).toISOString().slice(0, 10)}::date)`);

    // ---- tenant
    const userId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const key = generateProjectKey("prod");
    const wrappedDek = await newWrappedDek(kmsFromEnv());
    const planIds = { Free: crypto.randomUUID(), Pro: crypto.randomUUID(), Team: crypto.randomUUID() };
    const personas = buildPersonas();

    await system.db.transaction(async (tx) => {
      await tx.execute(sql`insert into users (id, email, name, password_hash) values (${userId}, ${DEMO_EMAIL}, 'Demo Founder', ${await hash(DEMO_PASSWORD)})`);
      await tx.execute(sql`insert into workspaces (id, name, wrapped_dek, signup_email_domain, retention_days, ingest_quota_month)
                           values (${workspaceId}, 'Acme AI (demo)', ${wrappedDek}, 'marginly.dev', 90, 5000000)`);
      await tx.execute(sql`insert into workspace_members (workspace_id, user_id, role) values (${workspaceId}, ${userId}, 'owner')`);
      await tx.execute(sql`insert into projects (id, workspace_id, name, env) values (${projectId}, ${workspaceId}, 'Production', 'prod')`);
      await tx.execute(sql`insert into project_keys (workspace_id, project_id, name, key_hash, prefix) values (${workspaceId}, ${projectId}, 'demo', ${key.hash}, ${key.prefix})`);
      await tx.execute(sql`insert into alert_channels (workspace_id, kind, target) values (${workspaceId}, 'email', ${DEMO_EMAIL})`);
      await tx.execute(sql`insert into plans (id, workspace_id, project_id, name, entity_kind, price_micro) values
        (${planIds.Free}, ${workspaceId}, ${projectId}, 'Free', 'user', 0),
        (${planIds.Pro}, ${workspaceId}, ${projectId}, 'Pro', 'user', 29000000),
        (${planIds.Team}, ${workspaceId}, ${projectId}, 'Team', 'user', 99000000)`);
      const assignments = personas.map((p) => ({ external_id: p.id, plan_id: planIds[p.plan] }));
      await tx.execute(sql`insert into entity_plans (workspace_id, project_id, kind, external_id, plan_id)
        select ${workspaceId}::uuid, ${projectId}::uuid, 'user', x.external_id, x.plan_id
          from jsonb_to_recordset(${JSON.stringify(assignments)}::jsonb) as x(external_id text, plan_id uuid)`);
      // A few customers pay something other than list price (annual discount, custom deal).
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
      await tx.execute(sql`insert into revenue (workspace_id, project_id, kind, external_id, plan_id, amount_micro, period, source) values
        (${workspaceId}, ${projectId}, 'user', 'user_120', ${planIds.Team}, 249000000, ${month}::date, 'manual'),
        (${workspaceId}, ${projectId}, 'user', 'user_010', ${planIds.Team}, 79000000, ${month}::date, 'manual'),
        (${workspaceId}, ${projectId}, 'user', 'user_007', ${planIds.Pro}, 23200000, ${month}::date, 'csv')`);
      await tx.execute(sql`insert into budgets (workspace_id, project_id, name, scope, scope_value, "window", threshold_micro, action, fail_mode) values
        (${workspaceId}, ${projectId}, 'Per-user daily soft cap', 'user', null, 'day', 5000000, 'soft', 'open'),
        (${workspaceId}, ${projectId}, 'Per-user monthly hard cap', 'user', null, 'month', 150000000, 'hard', 'open'),
        (${workspaceId}, ${projectId}, 'Free plan monthly cap', 'plan', ${planIds.Free}, 'month', 10000000, 'hard', 'open'),
        (${workspaceId}, ${projectId}, 'Whole project', 'project', null, 'month', 4000000000, 'soft', 'open')`);
    });

    // ---- events
    const batch: UsageEvent[] = [];
    let total = 0;
    const flush = async () => {
      if (!batch.length) return;
      await commitBatch(ctx, { workspaceId, projectId, receivedAt: Date.now(), events: batch.splice(0) });
    };
    for (let d = 0; d < DAYS; d++) {
      const dayStart = today - (DAYS - 1 - d) * 86_400_000;
      const dayEnd = Math.min(dayStart + 86_400_000, now.getTime());
      const weekday = new Date(dayStart).getUTCDay();
      const weekendFactor = weekday === 0 || weekday === 6 ? 0.45 : 1;
      const growth = 0.75 + (d / DAYS) * 0.5; // usage drifts up over the month
      for (const p of personas) {
        const spike = p.spikeFrom !== null && d >= p.spikeFrom ? p.spikeFactor : 1;
        const count = Math.round(p.rate * weekendFactor * growth * spike * between(0.6, 1.4) * ((dayEnd - dayStart) / 86_400_000));
        for (let n = 0; n < count; n++) {
          const feature = pickFeature(p.agentBias);
          const [provider, model] = pick(feature.models);
          const tokensIn = Math.round(between(feature.in[0], feature.in[1]));
          const roll = rand();
          batch.push({
            event_id: uuidv7(dayStart),
            ts: Math.floor(between(dayStart, dayEnd)),
            provider,
            // A fine-tuned model with no price on file: shows the "unpriced" banner (never counted as $0).
            model: roll < 0.004 ? "ft:gpt-4o-mini:acme:support-v2" : model,
            tokens_in: tokensIn,
            tokens_out: Math.round(between(feature.out[0], feature.out[1])),
            tokens_cached: rand() < 0.3 ? Math.round(tokensIn * between(0.2, 0.8)) : 0,
            latency_ms: Math.round(between(180, 4_500)),
            status: rand() < 0.012 ? "error" : "ok",
            // ~3% of traffic is missing a user tag: shows the "untagged spend" banner.
            user_id: roll > 0.97 ? null : p.id,
            org_id: p.org,
            feature: roll > 0.985 ? null : feature.name,
            tags: {},
          });
          total++;
          if (batch.length >= 1_000) await flush();
        }
      }
      await flush();
      process.stdout.write(`\rseeded day ${d + 1}/${DAYS} (${total.toLocaleString("en-US")} events)`);
    }
    process.stdout.write("\n");

    const reconciled = await reconcileCounters(ctx);
    console.log(`counters rebuilt from rollups: ${reconciled.fields} subjects across ${reconciled.budgets} budgets`);
    console.log(`\nDemo ready.\n  Login:       ${DEMO_EMAIL} / ${DEMO_PASSWORD}\n  Project key: ${key.key}\n  (the key is shown here once; it is stored only as a hash)`);
  } finally {
    await closeWorkerContext(ctx);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
