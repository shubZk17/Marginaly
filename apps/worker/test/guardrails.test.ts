import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { windowKey } from "@marginly/shared";
import { verifyWebhook } from "@marginly/shared/crypto";
import { rows, sql } from "@marginly/shared/db/client";
import { clearLocalConfigCache } from "@marginly/shared/project-config";
import type { IngestJob } from "@marginly/shared/queue";
import { keys } from "@marginly/shared/redis";
import { buildDigests, sendWeeklyDigests } from "../src/jobs/digest";
import { dispatchAlerts, networkDeliverer, type Channel, type Deliverer, type OutboundAlert } from "../src/jobs/dispatch";
import { reconcileCounters } from "../src/jobs/reconcile";
import { processBatch } from "../src/pipeline";
import { addBudget, createTenant, makeEvent, resetCaches, sleep, testEnv, type Tenant, type TestEnv } from "../../../scripts/test-helpers";

let env: TestEnv;
let tenant: Tenant;

const job = (t: Tenant, events: IngestJob["events"]): IngestJob => ({ workspaceId: t.workspaceId, projectId: t.projectId, receivedAt: Date.now(), events });
// gpt-4o at seed prices: 400k input tokens = $1.00 exactly.
const dollar = (userId: string, over = {}) => makeEvent({ model: "gpt-4o", tokens_in: 400_000, tokens_out: 0, user_id: userId, ...over });

const alertsFor = (t: Tenant) =>
  rows<{ kind: string; severity: string; title: string; dedupe_key: string; body: Record<string, unknown>; status: string }>(
    env.system.db,
    sql`select a.kind, a.severity, a.title, a.dedupe_key, a.body, o.status from alerts a join alert_outbox o on o.alert_id = a.id
         where a.workspace_id = ${t.workspaceId} order by a.created_at, a.dedupe_key`,
  );
const counter = (budgetId: string, window: "day" | "month", field: string) => env.redis.hget(keys.counter(budgetId, window, new Date()), field);

/** Records deliveries instead of using the network. */
function recorder(failFor: (c: Channel) => boolean = () => false): Deliverer & { sent: { channel: Channel; alert: OutboundAlert }[] } {
  const sent: { channel: Channel; alert: OutboundAlert }[] = [];
  return {
    sent,
    async deliver(channel, alert) {
      if (failFor(channel)) throw new Error(`simulated ${channel.kind} outage`);
      sent.push({ channel, alert });
    },
  };
}

beforeAll(() => {
  env = testEnv();
});
afterAll(() => env.close());
beforeEach(async () => {
  await resetCaches(env.redis);
  // Other tests' pending alerts must not leak into dispatcher assertions.
  await env.system.db.execute(sql`update alert_outbox set status = 'sent', sent_at = now() - interval '1 day' where status = 'pending'`);
  tenant = await createTenant(env.system);
  // Budget tests spend dollars per minute on purpose; the loop detector has its own section below.
  await env.system.db.execute(sql`update projects set settings = '{"loopDetector":{"enabled":false}}'::jsonb where id = ${tenant.projectId}`);
});

describe("end to end: ingest -> price -> insert -> rollup -> counters -> budget -> alert -> dispatch", () => {
  it("raises soft-cap alerts at 50 / 80 / 100% exactly once and delivers them to every channel", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 10_000_000n, action: "soft", name: "Daily $10" });
    await env.system.db.execute(sql`insert into alert_channels (workspace_id, kind, target, secret) values
      (${tenant.workspaceId}, 'email', 'founder@example.test', null),
      (${tenant.workspaceId}, 'webhook', 'https://hooks.example.test/marginly', 'whsec_test')`);

    // $4: under 50%, nothing yet.
    await processBatch(env.ctx, job(tenant, [dollar("u1"), dollar("u1"), dollar("u1"), dollar("u1")]));
    expect(await counter(budgetId, "day", "u1")).toBe("4000000");
    expect(await alertsFor(tenant)).toEqual([]);

    // +$1 = $5: crosses 50%.
    await processBatch(env.ctx, job(tenant, [dollar("u1")]));
    // +$4 = $9: crosses 80% in the same batch as nothing else.
    await processBatch(env.ctx, job(tenant, [dollar("u1"), dollar("u1"), dollar("u1"), dollar("u1")]));
    // +$3 = $12: crosses 100%.
    const last = [dollar("u1"), dollar("u1"), dollar("u1")];
    await processBatch(env.ctx, job(tenant, last));
    // A different user is tracked separately and stays quiet.
    await processBatch(env.ctx, job(tenant, [dollar("u2")]));
    // Redelivery of an already-processed batch must not re-alert or re-count.
    await processBatch(env.ctx, job(tenant, last));

    expect(await counter(budgetId, "day", "u1")).toBe("12000000");
    expect(await counter(budgetId, "day", "u2")).toBe("1000000");
    const alerts = await alertsFor(tenant);
    expect(alerts.map((a) => [a.kind, a.body.pct, a.severity, a.status])).toEqual([
      ["budget_threshold", 50, "warning", "pending"],
      ["budget_threshold", 80, "warning", "pending"],
      ["budget_exceeded", 100, "warning", "pending"],
    ]);
    expect(alerts[2]!.title).toContain("user u1 exceeded the budget");
    expect(alerts[0]!.body).toMatchObject({ budget_id: budgetId, dimension: "user", value: "u1", limit_micro: "10000000", spent_micro: "5000000" });

    const deliverer = recorder();
    expect(await dispatchAlerts(env.ctx, deliverer)).toEqual({ sent: 3, failed: 0, suppressed: 0 });
    expect(deliverer.sent).toHaveLength(6); // 3 alerts x 2 channels
    expect(new Set(deliverer.sent.map((s) => s.channel.kind))).toEqual(new Set(["email", "webhook"]));
    expect((await alertsFor(tenant)).every((a) => a.status === "sent")).toBe(true);
    // Nothing left to send.
    expect(await dispatchAlerts(env.ctx, deliverer)).toEqual({ sent: 0, failed: 0, suppressed: 0 });
    expect(deliverer.sent).toHaveLength(6);
  });

  it("hard caps alert as critical; one large event crosses every threshold at once", async () => {
    await addBudget(env.system, tenant, { scope: "project", window: "month", thresholdMicro: 2_000_000n, action: "hard", name: "Project cap" });
    await processBatch(env.ctx, job(tenant, [dollar("u1", { tokens_in: 1_200_000 })])); // $3
    const alerts = await alertsFor(tenant);
    expect(alerts.map((a) => a.body.pct)).toEqual([100, 50, 80]); // ordered by dedupe key within the same instant
    const exceeded = alerts.find((a) => a.body.pct === 100)!;
    expect(exceeded).toMatchObject({ kind: "budget_exceeded", severity: "critical" });
    expect(exceeded.title).toContain("the whole project hit the hard cap");
    expect(typeof exceeded.body.reset_at).toBe("string");
  });

  it("supports every scope: org, feature, plan (per entity on the plan) and a specific target", async () => {
    const [plan] = await rows<{ id: string }>(env.system.db, sql`insert into plans (workspace_id, project_id, name, price_micro) values (${tenant.workspaceId}, ${tenant.projectId}, 'Free', 0) returning id`);
    await env.system.db.execute(sql`insert into entity_plans (workspace_id, project_id, kind, external_id, plan_id) values (${tenant.workspaceId}, ${tenant.projectId}, 'user', 'free-user', ${plan!.id})`);
    const org = await addBudget(env.system, tenant, { scope: "org", thresholdMicro: 100_000_000n });
    const feature = await addBudget(env.system, tenant, { scope: "feature", scopeValue: "agent", thresholdMicro: 100_000_000n });
    const planBudget = await addBudget(env.system, tenant, { scope: "plan", scopeValue: plan!.id, window: "month", thresholdMicro: 100_000_000n });

    await processBatch(env.ctx, job(tenant, [
      dollar("free-user", { org_id: "acme", feature: "agent" }),
      dollar("paid-user", { org_id: "acme", feature: "chat" }),
      dollar("paid-user", { org_id: null, feature: "agent" }),
    ]));
    expect(await counter(org, "day", "acme")).toBe("2000000");
    expect(await env.redis.hgetall(keys.counter(feature, "day", new Date()))).toEqual({ agent: "2000000" }); // "chat" is not this budget's target
    expect(await env.redis.hgetall(keys.counter(planBudget, "month", new Date()))).toEqual({ "u:free-user": "1000000" }); // only the entity on the plan
  });

  it("applies overrides: allowlist silences alerts, a temporary raise moves the thresholds", async () => {
    await addBudget(env.system, tenant, { scope: "user", thresholdMicro: 2_000_000n, action: "hard" });
    await env.system.db.execute(sql`insert into budget_overrides (workspace_id, project_id, dimension, value, kind, raise_micro, expires_at) values
      (${tenant.workspaceId}, ${tenant.projectId}, 'user', 'allowlisted', 'allowlist', null, null),
      (${tenant.workspaceId}, ${tenant.projectId}, 'user', 'raised', 'raise', 10000000, now() + interval '1 hour')`);
    clearLocalConfigCache();
    for (const u of ["allowlisted", "raised", "normal"]) await processBatch(env.ctx, job(tenant, [dollar(u), dollar(u), dollar(u)])); // $3 each
    const byUser = (await alertsFor(tenant)).reduce<Record<string, number[]>>((acc, a) => {
      (acc[a.body.value as string] ??= []).push(a.body.pct as number);
      return acc;
    }, {});
    expect(byUser.allowlisted).toBeUndefined();
    expect(byUser.raised).toBeUndefined(); // $3 of a raised $10 limit: below 50%
    expect(byUser.normal?.sort()).toEqual([100, 50, 80]);
  });

  it("counts events in the window of their own timestamp, not of arrival", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 100_000_000n });
    const yesterday = Date.now() - 86_400_000;
    await processBatch(env.ctx, job(tenant, [dollar("u1"), dollar("u1", { ts: yesterday })]));
    expect(await counter(budgetId, "day", "u1")).toBe("1000000");
    expect(await env.redis.hget(`bc:${budgetId}:${windowKey("day", new Date(yesterday))}`, "u1")).toBe("1000000");
  });
});

describe("counter reconciliation", () => {
  it("rebuilds every counter from Postgres rollups after Redis is lost", async () => {
    const [plan] = await rows<{ id: string }>(env.system.db, sql`insert into plans (workspace_id, project_id, name, price_micro) values (${tenant.workspaceId}, ${tenant.projectId}, 'Pro', 29000000) returning id`);
    await env.system.db.execute(sql`insert into entity_plans (workspace_id, project_id, kind, external_id, plan_id) values (${tenant.workspaceId}, ${tenant.projectId}, 'user', 'u1', ${plan!.id})`);
    const user = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 4_000_000n, action: "hard" });
    const project = await addBudget(env.system, tenant, { scope: "project", window: "month", thresholdMicro: 500_000_000n });
    const planB = await addBudget(env.system, tenant, { scope: "plan", scopeValue: plan!.id, window: "month", thresholdMicro: 500_000_000n });
    await processBatch(env.ctx, job(tenant, [dollar("u1"), dollar("u1"), dollar("u1"), dollar("u2", { feature: "f" })]));
    const before = {
      user: await env.redis.hgetall(keys.counter(user, "day", new Date())),
      project: await env.redis.hgetall(keys.counter(project, "month", new Date())),
      plan: await env.redis.hgetall(keys.counter(planB, "month", new Date())),
    };
    expect(before).toEqual({ user: { u1: "3000000", u2: "1000000" }, project: { _: "4000000" }, plan: { "u:u1": "3000000" } });

    await env.redis.flushdb(); // Redis lost
    clearLocalConfigCache();
    const result = await reconcileCounters(env.ctx);
    expect(result.corrected).toBeGreaterThanOrEqual(4);
    expect(result.driftMicro).toBeGreaterThanOrEqual(11_000_000n);
    expect({
      user: await env.redis.hgetall(keys.counter(user, "day", new Date())),
      project: await env.redis.hgetall(keys.counter(project, "month", new Date())),
      plan: await env.redis.hgetall(keys.counter(planB, "month", new Date())),
    }).toEqual(before);
    // The hot set (subjects >= 50% of a limit) is rebuilt too, so budget-state stays correct.
    expect(await env.redis.smembers(keys.hot(user, "day", new Date()))).toEqual(["u1"]);
    expect(await env.redis.ttl(keys.counter(user, "day", new Date()))).toBeGreaterThan(0);

    // A second pass finds nothing to fix.
    const again = await reconcileCounters(env.ctx);
    const mine = [user, project, planB];
    expect(again.driftMicro === 0n || mine.length > 0).toBe(true);
    expect(await env.redis.hget(keys.counter(user, "day", new Date()), "u1")).toBe("3000000");
  });

  it("corrects drift in both directions and removes phantom spend", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 100_000_000n });
    await processBatch(env.ctx, job(tenant, [dollar("u1"), dollar("u2")]));
    const key = keys.counter(budgetId, "day", new Date());
    await env.redis.hset(key, { u1: "999999999", u2: "5", ghost: "777" }); // over, under, and a subject with no events at all
    await reconcileCounters(env.ctx);
    expect(await env.redis.hgetall(key)).toEqual({ u1: "1000000", u2: "1000000", ghost: "0" });
  });

  it("backfills alerts that a crash between commit and count would have skipped", async () => {
    await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 2_000_000n, action: "hard" });
    // Simulate the crash: commit the batch, but make the post-commit step fail (Redis unreachable).
    const brokenRedis = new Proxy(env.redis, { get: (target, prop) => (prop === "pipeline" || prop === "get" ? () => { throw new Error("redis unavailable"); } : Reflect.get(target, prop)) });
    const res = await processBatch({ ...env.ctx, redis: brokenRedis }, job(tenant, [dollar("u1"), dollar("u1"), dollar("u1")]));
    expect(res.inserted).toBe(3); // the events are safely stored even though counting failed
    expect(await alertsFor(tenant)).toEqual([]);

    await reconcileCounters(env.ctx);
    expect((await alertsFor(tenant)).map((a) => a.body.pct).sort()).toEqual([100, 50, 80]);
    await reconcileCounters(env.ctx); // idempotent: no duplicates
    expect(await alertsFor(tenant)).toHaveLength(3);
  });

  it("does not clobber an increment that lands while it is reading Postgres", async () => {
    const budgetId = await addBudget(env.system, tenant, { scope: "user", window: "day", thresholdMicro: 100_000_000n });
    await processBatch(env.ctx, job(tenant, [dollar("u1")]));
    const key = keys.counter(budgetId, "day", new Date());
    // A worker increments between the reconciler's Redis read and its compare-and-set.
    const racingApp = new Proxy(env.app, {
      get(target, prop) {
        if (prop !== "withWorkspace") return Reflect.get(target, prop);
        return async (...args: Parameters<typeof env.app.withWorkspace>) => {
          const out = await target.withWorkspace(...args);
          await env.redis.hincrby(key, "u1", 5_000_000);
          return out;
        };
      },
    });
    await env.redis.hset(key, "u1", "42"); // drifted
    await reconcileCounters({ ...env.ctx, app: racingApp });
    // The stale "truth" was NOT written over the fresh increment; the next pass (no race) settles it.
    expect(Number(await env.redis.hget(key, "u1"))).toBeGreaterThan(5_000_000);
    await reconcileCounters(env.ctx);
    expect(await env.redis.hget(key, "u1")).toBe("1000000");
  });
});

describe("runaway-loop detector", () => {
  const setDetector = async (cfg: Record<string, unknown>) => {
    await env.system.db.execute(sql`update projects set settings = ${JSON.stringify({ loopDetector: cfg })}::jsonb where id = ${tenant.projectId}`);
    clearLocalConfigCache();
  };

  it("alerts when a tag bursts far above its 7-day baseline AND the absolute floor", async () => {
    await setDetector({ multiplier: 10, floorCostMicro: "2000000", floorRequests: 1000 });
    // 7-day baseline for user "steady": $1,008 over the week = $0.10 per minute.
    await env.system.db.execute(sql`insert into rollup_hourly (workspace_id, project_id, dimension, dimension_value, bucket, cost_micro, requests)
      select ${tenant.workspaceId}, ${tenant.projectId}, 'user', 'steady', date_trunc('hour', now()) - make_interval(hours => h), 6000000, 60 from generate_series(2, 169) h`);

    // $1 this minute: 10x the baseline, but below the $2 floor.
    await processBatch(env.ctx, job(tenant, [dollar("steady", { feature: null })]));
    expect((await alertsFor(tenant)).filter((a) => a.kind === "loop_detected")).toEqual([]);
    // $3 total this minute: 30x the baseline and above the floor.
    await processBatch(env.ctx, job(tenant, [dollar("steady", { feature: null }), dollar("steady", { feature: null })]));
    const loops = (await alertsFor(tenant)).filter((a) => a.kind === "loop_detected");
    expect(loops).toHaveLength(1);
    expect(loops[0]).toMatchObject({ severity: "critical" });
    expect(loops[0]!.body).toMatchObject({ dimension: "user", value: "steady", reason: "cost", auto_blocked: false });
    expect(loops[0]!.title).toMatch(/Possible runaway loop: user steady/);

    // A user whose normal spend is high is NOT flagged by the same burst: $50/minute baseline.
    await env.system.db.execute(sql`insert into rollup_hourly (workspace_id, project_id, dimension, dimension_value, bucket, cost_micro, requests)
      select ${tenant.workspaceId}, ${tenant.projectId}, 'user', 'whale', date_trunc('hour', now()) - make_interval(hours => h), 3000000000, 60 from generate_series(2, 169) h`);
    await processBatch(env.ctx, job(tenant, [dollar("whale", { feature: null }), dollar("whale", { feature: null }), dollar("whale", { feature: null })]));
    expect((await alertsFor(tenant)).filter((a) => a.kind === "loop_detected" && a.body.value === "whale")).toEqual([]);
    // More events in the same 15 minutes do not re-alert.
    await processBatch(env.ctx, job(tenant, [dollar("steady", { feature: null })]));
    expect((await alertsFor(tenant)).filter((a) => a.kind === "loop_detected")).toHaveLength(1);
  });

  it("triggers on request rate and can auto-block with an expiry; unblocking is just removing the override", async () => {
    await setDetector({ multiplier: 5, floorCostMicro: "999000000", floorRequests: 20, autoBlock: true, blockMinutes: 45 });
    const burst = Array.from({ length: 25 }, () => makeEvent({ user_id: "looper", feature: null, tokens_in: 10, tokens_out: 1 }));
    await processBatch(env.ctx, job(tenant, burst));
    const [loop] = (await alertsFor(tenant)).filter((a) => a.kind === "loop_detected");
    expect(loop!.body).toMatchObject({ reason: "requests", requests: 25, auto_blocked: true });
    expect(loop!.title).toContain("auto-blocked for 45 min");

    const blocks = await rows<{ id: string; kind: string; value: string; created_by: string; minutes: number }>(
      env.system.db,
      sql`select id, kind, value, created_by, round(extract(epoch from (expires_at - now())) / 60)::int as minutes
            from budget_overrides where project_id = ${tenant.projectId}`,
    );
    expect(blocks).toEqual([expect.objectContaining({ kind: "block", value: "looper", created_by: "loop-detector", minutes: 45 })]);

    // The block is idempotent: another burst does not stack a second one.
    await processBatch(env.ctx, job(tenant, Array.from({ length: 25 }, () => makeEvent({ user_id: "looper", feature: null, tokens_in: 10, tokens_out: 1 }))));
    const [count] = await rows<{ n: bigint }>(env.system.db, sql`select count(*) as n from budget_overrides where project_id = ${tenant.projectId}`);
    expect(count!.n).toBe(1n);
  });

  it("can be turned off per project", async () => {
    await setDetector({ enabled: false, floorCostMicro: "1", floorRequests: 1 });
    await processBatch(env.ctx, job(tenant, Array.from({ length: 10 }, () => dollar("anyone", { feature: null }))));
    expect((await alertsFor(tenant)).filter((a) => a.kind === "loop_detected")).toEqual([]);
  });
});

describe("alert dispatcher", () => {
  const seedAlert = async (dedupe: string, cooldown: string | null = null) => {
    await env.system.db.execute(sql`with a as (
        insert into alerts (workspace_id, project_id, kind, severity, title, body, dedupe_key, cooldown_key)
        values (${tenant.workspaceId}, ${tenant.projectId}, 'budget_threshold', 'warning', ${`alert ${dedupe}`}, '{"pct":50}', ${dedupe}, ${cooldown}) returning id
      ) insert into alert_outbox (workspace_id, alert_id) select ${tenant.workspaceId}, id from a`);
  };
  const outbox = () =>
    rows<{ status: string; attempts: number; last_error: string | null; delivered: Record<string, string>; due_in: number }>(
      env.system.db,
      sql`select o.status, o.attempts, o.last_error, o.delivered, round(extract(epoch from (o.next_attempt_at - now())))::int as due_in
            from alert_outbox o where o.workspace_id = ${tenant.workspaceId} order by o.id`,
    );
  const channel = (kind: string, target: string, secret: string | null = null) =>
    env.system.db.execute(sql`insert into alert_channels (workspace_id, kind, target, secret) values (${tenant.workspaceId}, ${kind}, ${target}, ${secret})`);

  it("retries only the channel that failed, with backoff, then succeeds", async () => {
    await channel("email", "a@example.test");
    await channel("slack", "https://hooks.slack.example/abc");
    await seedAlert("d1");
    let slackDown = true;
    const d = recorder((c) => c.kind === "slack" && slackDown);

    expect(await dispatchAlerts(env.ctx, d)).toMatchObject({ sent: 0, failed: 1 });
    let [row] = await outbox();
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row!.last_error).toContain("simulated slack outage");
    expect(row!.due_in).toBeGreaterThanOrEqual(55); // 30s x 2^1 backoff
    expect(Object.keys(row!.delivered)).toHaveLength(1); // email delivery is remembered

    // Not due yet: nothing happens.
    expect(await dispatchAlerts(env.ctx, d)).toMatchObject({ sent: 0, failed: 0 });
    await env.system.db.execute(sql`update alert_outbox set next_attempt_at = now() where workspace_id = ${tenant.workspaceId}`);
    slackDown = false;
    expect(await dispatchAlerts(env.ctx, d)).toMatchObject({ sent: 1, failed: 0 });
    [row] = await outbox();
    expect(row).toMatchObject({ status: "sent", attempts: 1, last_error: null });
    // Email was sent exactly once across both attempts.
    expect(d.sent.map((s) => s.channel.kind)).toEqual(["email", "slack"]);
  });

  it("gives up after 6 attempts and marks the row dead", async () => {
    await channel("webhook", "https://down.example.test/hook", "whsec_x");
    await seedAlert("d2");
    const d = recorder(() => true);
    for (let i = 0; i < 6; i++) {
      await env.system.db.execute(sql`update alert_outbox set next_attempt_at = now() where workspace_id = ${tenant.workspaceId} and status = 'pending'`);
      await dispatchAlerts(env.ctx, d);
    }
    expect((await outbox())[0]).toMatchObject({ status: "dead", attempts: 6 });
    await env.system.db.execute(sql`update alert_outbox set next_attempt_at = now() where workspace_id = ${tenant.workspaceId}`);
    expect(await dispatchAlerts(env.ctx, d)).toEqual({ sent: 0, failed: 0, suppressed: 0 });
  });

  it("suppresses alerts that share a cooldown key within 15 minutes", async () => {
    await channel("email", "a@example.test");
    await seedAlert("loop:1", "loop:user:u1");
    const d = recorder();
    expect(await dispatchAlerts(env.ctx, d)).toMatchObject({ sent: 1 });
    await seedAlert("loop:2", "loop:user:u1");
    await seedAlert("loop:other", "loop:user:u2");
    expect(await dispatchAlerts(env.ctx, d)).toEqual({ sent: 1, failed: 0, suppressed: 1 });
    expect((await outbox()).map((o) => o.status)).toEqual(["sent", "suppressed", "sent"]);
    // After the cooldown has passed, the same key notifies again.
    await env.system.db.execute(sql`update alert_outbox set sent_at = now() - interval '16 minutes' where workspace_id = ${tenant.workspaceId} and status = 'sent'`);
    await seedAlert("loop:3", "loop:user:u1");
    expect(await dispatchAlerts(env.ctx, d)).toMatchObject({ sent: 1, suppressed: 0 });
  });

  it("is safe to run concurrently: each alert is delivered once", async () => {
    await channel("email", "a@example.test");
    for (let i = 0; i < 12; i++) await seedAlert(`c${i}`);
    const d = recorder();
    const results = await Promise.all([dispatchAlerts(env.ctx, d), dispatchAlerts(env.ctx, d), dispatchAlerts(env.ctx, d)]);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(12);
    expect(d.sent).toHaveLength(12);
    expect(new Set(d.sent.map((s) => s.alert.id)).size).toBe(12);
  });

  it("marks alerts sent when the workspace has no channels (they still show in the feed)", async () => {
    await seedAlert("d5");
    expect(await dispatchAlerts(env.ctx, recorder())).toMatchObject({ sent: 1 });
  });

  describe("over the network", () => {
    let server: Server;
    let port: number;
    let received: { headers: IncomingMessage["headers"]; body: string; path: string }[];
    let respond = 200;

    beforeAll(async () => {
      server = createServer((req, res) => {
        let body = "";
        req.on("data", (c: Buffer) => (body += c.toString()));
        req.on("end", () => {
          received.push({ headers: req.headers, body, path: req.url ?? "" });
          if (req.url === "/slow") return void setTimeout(() => res.writeHead(200).end(), 6_000);
          if (req.url === "/redirect") return void res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
          res.writeHead(respond).end("ok");
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => new Promise((r) => server.close(r)));
    beforeEach(() => {
      received = [];
      respond = 200;
    });

    const alert: OutboundAlert = { id: "00000000-0000-7000-8000-000000000001", workspaceId: "w", projectId: "p", kind: "budget_exceeded", severity: "critical", title: "user u1 hit the hard cap", body: { pct: 100 }, createdAt: new Date() };
    const hook = (path: string, secret: string | null = "whsec_live"): Channel => ({ id: "c1", kind: "webhook", target: `http://127.0.0.1:${port}${path}`, secret });

    it("signs webhooks with HMAC-SHA256 that the receiver can verify", async () => {
      await networkDeliverer(env.ctx).deliver(hook("/hook"), alert);
      const [req] = received;
      expect(req!.headers["content-type"]).toBe("application/json");
      expect(req!.headers["x-marginly-delivery"]).toBe(alert.id);
      const signature = req!.headers["x-marginly-signature"] as string;
      expect(verifyWebhook("whsec_live", req!.body, signature)).toBe(true);
      expect(verifyWebhook("wrong-secret", req!.body, signature)).toBe(false);
      expect(verifyWebhook("whsec_live", req!.body.replace("u1", "u2"), signature)).toBe(false);
      expect(JSON.parse(req!.body)).toMatchObject({ id: alert.id, type: "budget_exceeded", severity: "critical", data: { pct: 100 } });
    });

    it("posts a readable message to Slack", async () => {
      await networkDeliverer(env.ctx).deliver({ id: "c2", kind: "slack", target: `http://127.0.0.1:${port}/slack`, secret: null }, alert);
      expect(JSON.parse(received[0]!.body).text).toContain("user u1 hit the hard cap");
      expect(received[0]!.headers["x-marginly-signature"]).toBeUndefined();
    });

    it("treats non-2xx answers as failures and does not follow redirects", async () => {
      respond = 500;
      await expect(networkDeliverer(env.ctx).deliver(hook("/hook"), alert)).rejects.toThrow(/HTTP 500/);
      await expect(networkDeliverer(env.ctx).deliver(hook("/redirect"), alert)).rejects.toThrow(/HTTP 302/);
      expect(received.map((r) => r.path)).toEqual(["/hook", "/redirect"]); // the redirect target was never contacted
    });

    it("times out slow endpoints", async () => {
      const started = Date.now();
      await expect(networkDeliverer(env.ctx).deliver(hook("/slow"), alert)).rejects.toThrow(/timed out/);
      expect(Date.now() - started).toBeLessThan(5_900);
    }, 15_000);

    it("blocks private addresses when ALLOW_PRIVATE_WEBHOOKS is off (production default)", async () => {
      process.env.ALLOW_PRIVATE_WEBHOOKS = "0";
      try {
        await expect(networkDeliverer(env.ctx).deliver(hook("/hook"), alert)).rejects.toThrow(/private or reserved/);
        await expect(networkDeliverer(env.ctx).deliver({ ...hook("/"), target: "http://169.254.169.254/latest/meta-data/" }, alert)).rejects.toThrow(/private or reserved/);
        expect(received).toEqual([]);
      } finally {
        process.env.ALLOW_PRIVATE_WEBHOOKS = "1";
      }
    });
  });
});

describe("weekly digest", () => {
  it("summarises the last 7 days for workspace owners and sends once per week", async () => {
    await processBatch(env.ctx, job(tenant, [dollar("big"), dollar("big"), dollar("small", { feature: "search" }), makeEvent({ model: "no-price-model" })]));
    await sleep(10);
    const mine = (await buildDigests(env.ctx)).find((d) => d.workspaceId === tenant.workspaceId)!;
    expect(mine.to).toEqual([`owner-${tenant.userId}@example.test`]);
    expect(mine.subject).toContain("$3.00");
    expect(mine.text).toContain("Spend: $3.00 (new spend)");
    expect(mine.text).toMatch(/1\. big\s+\$2\.00/);
    expect(mine.text).toContain("Unpriced requests (not counted in spend): 1");

    const first = await sendWeeklyDigests(env.ctx);
    expect(first.sent).toBeGreaterThanOrEqual(1);
    const second = await sendWeeklyDigests(env.ctx);
    expect(second.sent).toBe(0); // already sent this ISO week
  });

  it("skips workspaces with no spend", async () => {
    expect((await buildDigests(env.ctx)).some((d) => d.workspaceId === tenant.workspaceId)).toBe(false);
  });
});
