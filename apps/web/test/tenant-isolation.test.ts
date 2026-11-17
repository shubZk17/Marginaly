/**
 * Tenant isolation. Two layers are attacked:
 *   1. the database itself (Row-Level Security under the app role), table by table;
 *   2. every read path the web app exposes (dashboard queries and every /api/export table),
 *      called with workspace A's context but workspace B's project id.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rows, sql, type Tx } from "@marginly/shared/db/client";
import { loadProjectConfigFromDb, resolvePlans } from "@marginly/shared/project-config";
import { processBatch } from "../../worker/src/pipeline";
import { EXPORTS } from "../lib/server/exports";
import * as queries from "../lib/server/queries";
import { addBudget, createTenant, makeEvent, resetCaches, testEnv, type Tenant, type TestEnv } from "../../../scripts/test-helpers";

let env: TestEnv;
let a: Tenant;
let b: Tenant;

const TENANT_TABLES = [
  "workspace_members", "projects", "project_keys", "provider_connections", "usage_events", "entities", "rollup_hourly", "rollup_daily",
  "plans", "entity_plans", "revenue", "budgets", "budget_overrides", "alert_channels", "alerts", "alert_outbox", "audit_log",
] as const;

async function populate(t: Tenant, marker: string): Promise<void> {
  const { workspaceId: w, projectId: p } = t;
  await env.system.db.transaction(async (tx) => {
    await tx.execute(sql`insert into provider_connections (workspace_id, project_id, provider, encrypted_key, key_hint) values (${w}, ${p}, 'openai', ${`sealed-${marker}`}, 'abcd')`);
    const [plan] = await rows<{ id: string }>(tx, sql`insert into plans (workspace_id, project_id, name, price_micro) values (${w}, ${p}, ${`plan-${marker}`}, 29000000) returning id`);
    await tx.execute(sql`insert into entity_plans (workspace_id, project_id, kind, external_id, plan_id) values (${w}, ${p}, 'user', ${`user-${marker}`}, ${plan!.id})`);
    await tx.execute(sql`insert into revenue (workspace_id, project_id, kind, external_id, amount_micro, period) values (${w}, ${p}, 'user', ${`user-${marker}`}, 1000000, date_trunc('month', now())::date)`);
    await tx.execute(sql`insert into budget_overrides (workspace_id, project_id, dimension, value, kind) values (${w}, ${p}, 'user', ${`user-${marker}`}, 'vip')`);
    await tx.execute(sql`insert into alert_channels (workspace_id, kind, target, secret) values (${w}, 'webhook', ${`https://example.com/${marker}`}, ${`whsec-${marker}`})`);
    await tx.execute(sql`insert into audit_log (workspace_id, actor_type, actor_id, action, target) values (${w}, 'user', ${t.userId}, 'test.populate', ${marker})`);
  });
  await addBudget(env.system, t, { scope: "user", thresholdMicro: 1n, action: "soft", name: `budget-${marker}` });
  // Real events through the real pipeline: fills usage_events, rollups, entities, alerts and the outbox.
  await processBatch(env.ctx, {
    workspaceId: w, projectId: p, receivedAt: Date.now(),
    events: [makeEvent({ user_id: `user-${marker}`, org_id: `org-${marker}`, feature: `feature-${marker}` }), makeEvent({ user_id: `user-${marker}`, model: `unpriced-${marker}` })],
  });
}

/** The Postgres error message behind a failed statement (drizzle wraps it as `cause`). */
const pgError = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => "no error",
    (e: Error & { cause?: Error }) => e.cause?.message ?? e.message,
  );

beforeAll(async () => {
  env = testEnv();
  await resetCaches(env.redis);
  a = await createTenant(env.system, { name: "Tenant A" });
  b = await createTenant(env.system, { name: "Tenant B" });
  await populate(a, "AAAA");
  await populate(b, "BBBB");
});
afterAll(() => env.close());

describe("row-level security (app role)", () => {
  it("fixture sanity: both tenants have rows in every tenant table", async () => {
    for (const table of TENANT_TABLES) {
      for (const t of [a, b]) {
        const [r] = await rows<{ n: bigint }>(env.system.db, sql`select count(*) as n from ${sql.raw(table)} where workspace_id = ${t.workspaceId}`);
        expect(r!.n, `${table} for ${t.workspaceId}`).toBeGreaterThan(0n);
      }
    }
  });

  it.each(TENANT_TABLES)("%s: workspace A sees only its own rows", async (table) => {
    const seen = await env.app.withWorkspace(a.workspaceId, (tx) => rows<{ workspace_id: string }>(tx, sql`select workspace_id from ${sql.raw(table)}`));
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((r) => r.workspace_id))).toEqual(new Set([a.workspaceId]));
  });

  it.each(TENANT_TABLES)("%s: no workspace context means no rows at all", async (table) => {
    const seen = await rows<{ n: bigint }>(env.app.db, sql`select count(*) as n from ${sql.raw(table)}`);
    expect(seen[0]!.n).toBe(0n);
  });

  it.each(TENANT_TABLES)("%s: asking for B's rows by id from A's context returns nothing", async (table) => {
    const seen = await env.app.withWorkspace(a.workspaceId, (tx) => rows(tx, sql`select 1 from ${sql.raw(table)} where workspace_id = ${b.workspaceId}`));
    expect(seen).toEqual([]);
  });

  it("workspaces: A cannot read, rename or delete B", async () => {
    const res = await env.app.withWorkspace(a.workspaceId, async (tx) => ({
      visible: await rows<{ id: string }>(tx, sql`select id from workspaces`),
      updated: (await tx.execute(sql`update workspaces set name = 'pwned' where id = ${b.workspaceId}`)).rowCount,
      deleted: (await tx.execute(sql`delete from workspaces where id = ${b.workspaceId}`)).rowCount,
    }));
    expect(res.visible.map((w) => w.id)).toEqual([a.workspaceId]);
    expect(res.updated).toBe(0);
    expect(res.deleted).toBe(0);
    const [still] = await rows<{ name: string }>(env.system.db, sql`select name from workspaces where id = ${b.workspaceId}`);
    expect(still?.name).toBe("Tenant B");
  });

  it("writes into another workspace are rejected by the policy's WITH CHECK", async () => {
    const attempt = (fn: (tx: Tx) => Promise<unknown>) => env.app.withWorkspace(a.workspaceId, fn);
    expect(await pgError(attempt((tx) => tx.execute(sql`insert into budgets (workspace_id, project_id, name, scope, "window", threshold_micro, action) values (${b.workspaceId}, ${b.projectId}, 'x', 'project', 'day', 1, 'soft')`)))).toMatch(/row-level security/);
    expect(await pgError(attempt((tx) => tx.execute(sql`insert into usage_events (workspace_id, project_id, event_id, ts, provider, model) values (${b.workspaceId}, ${b.projectId}, gen_random_uuid(), now(), 'openai', 'gpt-4o')`)))).toMatch(/row-level security/);
    expect(await pgError(attempt((tx) => tx.execute(sql`insert into rollup_daily (workspace_id, project_id, dimension, dimension_value, bucket, cost_micro) values (${b.workspaceId}, ${b.projectId}, 'total', '', now(), 999)`)))).toMatch(/row-level security/);
    // Updates and deletes aimed at B silently match zero rows.
    const touched = await attempt(async (tx) => [
      (await tx.execute(sql`update budgets set threshold_micro = 999999 where project_id = ${b.projectId}`)).rowCount,
      (await tx.execute(sql`delete from project_keys where project_id = ${b.projectId}`)).rowCount,
      (await tx.execute(sql`update rollup_daily set cost_micro = 0 where project_id = ${b.projectId}`)).rowCount,
    ]);
    expect(touched).toEqual([0, 0, 0]);
  });

  it("the workspace setting cannot be smuggled across transactions (SET LOCAL is transaction-scoped)", async () => {
    await env.app.withWorkspace(b.workspaceId, (tx) => rows(tx, sql`select 1 from budgets`));
    // Same pool, next statement, no context: must see nothing even if it reuses B's connection.
    for (let i = 0; i < 20; i++) {
      const [r] = await rows<{ n: bigint; ws: string | null }>(env.app.db, sql`select count(*) as n, current_setting('app.workspace_id', true) as ws from budgets`);
      expect(r!.n).toBe(0n);
      expect(r!.ws ?? "").toBe("");
    }
  });

  it("raw events are append-only for the app role, and the audit log is append-only for everyone", async () => {
    expect(await pgError(env.app.withWorkspace(a.workspaceId, (tx) => tx.execute(sql`update usage_events set cost_micro = 0`)))).toMatch(/permission denied/);
    expect(await pgError(env.app.withWorkspace(a.workspaceId, (tx) => tx.execute(sql`delete from usage_events`)))).toMatch(/permission denied/);
    expect(await pgError(env.app.withWorkspace(a.workspaceId, (tx) => tx.execute(sql`delete from audit_log`)))).toMatch(/permission denied/);
    expect(await pgError(env.system.db.execute(sql`update audit_log set action = 'x'`))).toMatch(/permission denied|append-only/);
  });

  it("the app role cannot reach admin tables or bypass RLS", async () => {
    for (const table of ["admin_users", "admin_sessions", "view_as_tokens"]) {
      expect(await pgError(env.app.db.execute(sql`select * from ${sql.raw(table)}`))).toMatch(/permission denied/);
    }
    expect(await pgError(env.app.db.execute(sql`alter table budgets disable row level security`))).toMatch(/must be owner/);
    // With row_security = off a query that RLS would filter must ERROR rather than silently return everything.
    expect(await pgError(env.app.db.transaction(async (tx) => { await tx.execute(sql`set local row_security = off`); await tx.execute(sql`select count(*) from budgets`); }))).toMatch(/row-level security|row_security/);
    const [role] = await rows<{ rolbypassrls: boolean; rolsuper: boolean }>(env.app.db, sql`select rolbypassrls, rolsuper from pg_roles where rolname = current_user`);
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false });
  });
});

describe("web read paths: A's session, B's project id", () => {
  const range = queries.parseRange("30d");
  const asA = <T>(fn: (tx: Tx) => Promise<T>) => env.app.withWorkspace(a.workspaceId, fn, a.userId);
  const leak = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)).includes("BBBB");

  it.each(Object.keys(EXPORTS))("/api/export/%s returns nothing for B's project and never B's values", async (table) => {
    const forB = await asA((tx) => EXPORTS[table]!(tx, b.projectId, range, new URLSearchParams()));
    expect(forB).toEqual([]);
    const forA = await asA((tx) => EXPORTS[table]!(tx, a.projectId, range, new URLSearchParams()));
    expect(leak(forA)).toBe(false);
  });

  it("every export has data for its own tenant (so the empty results above are meaningful)", async () => {
    for (const table of Object.keys(EXPORTS)) {
      const own = await env.app.withWorkspace(b.workspaceId, (tx) => EXPORTS[table]!(tx, b.projectId, range, new URLSearchParams()), b.userId);
      expect(own.length, table).toBeGreaterThan(0);
    }
  });

  it("dashboard queries return zeros and empty lists for B's project", async () => {
    const res = await asA(async (tx) => ({
      overview: await queries.overview(tx, b.projectId, range),
      alerts: await queries.alertFeed(tx, b.projectId),
      users: await queries.usersList(tx, b.projectId, range.from, range.to, undefined),
      top: await queries.topBy(tx, b.projectId, "feature", range.from, range.to, 10),
      userFeatures: await queries.userFeatures(tx, b.projectId, "user-BBBB", range.from, range.to),
      margins: await queries.customerMargins(tx, b.projectId, "user", new Date()),
      marginKind: await queries.marginKind(tx, b.projectId, null),
      preview: await queries.previewBudget(tx, b.projectId, { scope: "user", scopeValue: null, window: "day", thresholdMicro: 1n }),
    }));
    expect(res.overview.range.requests).toBe(0n);
    expect(res.overview.monthToDate).toBe(0n);
    expect(res.overview.topUsers).toEqual([]);
    expect(res.alerts).toEqual([]);
    expect(res.users).toEqual([]);
    expect(res.top).toEqual([]);
    expect(res.userFeatures).toEqual([]);
    expect(res.margins).toEqual([]);
    expect(res.marginKind).toBe("user");
    expect(res.preview.count).toBe(0);
    expect(leak(res)).toBe(false);
  });

  it("guardrail config and plan lookups are tenant-scoped", async () => {
    const config = await loadProjectConfigFromDb(env.app, a.workspaceId, b.projectId);
    expect(config.budgets).toEqual([]);
    expect(config.overrides).toEqual([]);
    const planOf = await resolvePlans(env.app, a.workspaceId, b.projectId, [{ kind: "user", id: "user-BBBB" }]);
    expect(planOf("user", "user-BBBB")).toBeUndefined();
  });

  it("a user sees only the workspaces they belong to", async () => {
    const mine = await env.app.withUser(a.userId, (tx) => rows<{ id: string }>(tx, sql`select w.id from workspace_members m join workspaces w on w.id = m.workspace_id`));
    expect(mine.map((w) => w.id)).toEqual([a.workspaceId]);
    // ...and with only a user identity, no tenant data at all.
    const data = await env.app.withUser(a.userId, (tx) => rows<{ n: bigint }>(tx, sql`select (select count(*) from budgets) + (select count(*) from rollup_daily) + (select count(*) from project_keys) as n`));
    expect(data[0]!.n).toBe(0n);
  });
});
