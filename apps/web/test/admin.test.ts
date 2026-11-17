/**
 * Admin console boundary, tested at the database: the marginly_admin role cannot touch tenant
 * tables directly, every cross-tenant function checks the acting admin and writes the audit
 * log, view-as tokens round-trip into a read-only app session, and the audit log is append-only.
 */
import { randomUUID } from "node:crypto";
import { sha256Hex } from "@marginly/shared/crypto";
import { createDatabase, rows, sql, type Database } from "@marginly/shared/db/client";
import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkTotp } from "../lib/server/admin-auth";
import { createTenant, testEnv, type Tenant, type TestEnv } from "../../../scripts/test-helpers";

let env: TestEnv;
let admin: Database;
let t: Tenant;
let adminId: string;
let pendingAdminId: string;

/** The Postgres error message (drizzle wraps it as `cause`), or "ok" if the query succeeded. */
async function pgError(q: Promise<unknown>): Promise<string> {
  try {
    await q;
    return "ok";
  } catch (err) {
    return String((err as { cause?: { message?: string } }).cause?.message ?? (err as Error).message);
  }
}

const auditFor = (action: string) =>
  rows<{ actor_type: string; actor_id: string; workspace_id: string | null }>(env.system.db, sql`select actor_type, actor_id, workspace_id from audit_log where action = ${action} order by id desc limit 1`);

beforeAll(async () => {
  env = testEnv();
  admin = createDatabase(process.env.DATABASE_URL_ADMIN!, { max: 2 });
  t = await createTenant(env.system, { name: "Admin target" });
  adminId = randomUUID();
  pendingAdminId = randomUUID();
  await admin.db.execute(sql`insert into admin_users (id, email, password_hash, totp_enabled) values
    (${adminId}, ${`ops-${adminId}@marginly.test`}, 'x', true), (${pendingAdminId}, ${`new-${pendingAdminId}@marginly.test`}, 'x', false)`);
});
afterAll(async () => {
  await admin.close();
  await env.close();
});

describe("admin role", () => {
  it("has no direct access to tenant tables", async () => {
    for (const table of ["workspaces", "projects", "project_keys", "provider_connections", "usage_events", "rollup_daily", "users", "sessions", "revenue"]) {
      expect(await pgError(admin.db.execute(sql`select 1 from ${sql.raw(table)} limit 1`)), table).toMatch(/permission denied/);
    }
  });

  it("functions refuse unknown admins and admins who have not enrolled TOTP", async () => {
    expect(await pgError(admin.db.execute(sql`select * from admin_workspaces(${randomUUID()}, '', 10)`))).toMatch(/not an active admin/);
    expect(await pgError(admin.db.execute(sql`select * from admin_workspaces(${pendingAdminId}, '', 10)`))).toMatch(/not an active admin/);
  });

  it("the app and system roles cannot call admin functions", async () => {
    expect(await pgError(env.app.db.execute(sql`select * from admin_workspaces(${adminId}, '', 10)`))).toMatch(/permission denied/);
    expect(await pgError(env.system.db.execute(sql`select admin_platform(${adminId})`))).toMatch(/permission denied/);
  });
});

describe("audited admin functions", () => {
  it("search finds the workspace by name and by owner email; viewing detail is audited", async () => {
    const byName = await rows<{ id: string }>(admin.db, sql`select id from admin_workspaces(${adminId}, 'Admin target', 50)`);
    expect(byName.map((r) => r.id)).toContain(t.workspaceId);
    const byEmail = await rows<{ id: string }>(admin.db, sql`select id from admin_workspaces(${adminId}, ${`owner-${t.userId}`}, 50)`);
    expect(byEmail.map((r) => r.id)).toEqual([t.workspaceId]);

    const [d] = await rows<{ j: { workspace: Record<string, unknown>; keys: unknown[] } }>(admin.db, sql`select admin_workspace_detail(${adminId}, ${t.workspaceId}) as j`);
    expect(d!.j.workspace.id).toBe(t.workspaceId);
    expect(d!.j.workspace).not.toHaveProperty("wrapped_dek");
    expect(JSON.stringify(d!.j)).not.toContain(t.keyHash);
    expect((await auditFor("admin.workspace.view"))[0]).toMatchObject({ actor_type: "admin", actor_id: adminId, workspace_id: t.workspaceId });
  });

  it("suspend makes the project key unusable, returns key hashes for cache eviction, and is audited", async () => {
    const usable = async () => (await rows<{ usable: boolean }>(env.app.db, sql`select usable from auth_project_key(${t.keyHash})`))[0]!.usable;
    expect(await usable()).toBe(true);
    const hashes = await rows<{ h: string }>(admin.db, sql`select h from admin_set_status(${adminId}, ${t.workspaceId}, 'suspended', 'test') as h`);
    expect(hashes.map((r) => r.h)).toEqual([t.keyHash]);
    expect(await usable()).toBe(false);
    expect((await auditFor("admin.workspace.suspend"))[0]).toMatchObject({ actor_id: adminId, workspace_id: t.workspaceId });
    await admin.db.execute(sql`select * from admin_set_status(${adminId}, ${t.workspaceId}, 'active', null)`);
    expect(await usable()).toBe(true);

    await admin.db.execute(sql`select * from admin_set_keys_disabled(${adminId}, ${t.workspaceId}, true, null)`);
    expect(await usable()).toBe(false);
    await admin.db.execute(sql`select * from admin_set_keys_disabled(${adminId}, ${t.workspaceId}, false, null)`);
    expect(await usable()).toBe(true);
  });

  it("sets limits and extends trials", async () => {
    await admin.db.execute(sql`select * from admin_set_limits(${adminId}, ${t.workspaceId}, 5000, 50)`);
    const [r] = await rows<{ ingest_quota_month: bigint; ingest_rate_per_sec: number }>(env.app.db, sql`select ingest_quota_month, ingest_rate_per_sec from auth_project_key(${t.keyHash})`);
    expect(r).toEqual({ ingest_quota_month: 5000n, ingest_rate_per_sec: 50 });
    const [trial] = await rows<{ t: Date }>(admin.db, sql`select admin_extend_trial(${adminId}, ${t.workspaceId}, 30) as t`);
    expect(trial!.t.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });

  it("view-as tokens redeem into the right workspace for the app role, audit each request, and expire", async () => {
    const token = randomUUID();
    await admin.db.execute(sql`select admin_create_view_as(${adminId}, ${t.workspaceId}, ${sha256Hex(token)}, 30)`);
    const [v] = await rows<{ workspace_id: string; admin_id: string }>(env.app.db, sql`select * from redeem_view_as_token(${sha256Hex(token)}, '/app/overview')`);
    expect(v).toMatchObject({ workspace_id: t.workspaceId, admin_id: adminId });
    expect((await auditFor("view_as.request"))[0]).toMatchObject({ actor_type: "admin", actor_id: adminId, workspace_id: t.workspaceId });

    await admin.db.execute(sql`update view_as_tokens set expires_at = now() - interval '1 second' where token_hash = ${sha256Hex(token)}`);
    expect(await rows(env.app.db, sql`select * from redeem_view_as_token(${sha256Hex(token)}, '/app/overview')`)).toEqual([]);
  });

  it("aggregate views work", async () => {
    const [p] = await rows<{ j: { workspaces: number; db_bytes: number } }>(admin.db, sql`select admin_platform(${adminId}) as j`);
    expect(p!.j.workspaces).toBeGreaterThan(0);
    expect(p!.j.db_bytes).toBeGreaterThan(0);
    const [g] = await rows<{ j: { funnel: { signed_up: number } } }>(admin.db, sql`select admin_growth(${adminId}, 30) as j`);
    expect(g!.j.funnel.signed_up).toBeGreaterThan(0);
    const [a] = await rows<{ j: { spikes: unknown[]; domains: unknown[] } }>(admin.db, sql`select admin_abuse(${adminId}) as j`);
    expect(Array.isArray(a!.j.spikes)).toBe(true);
  });
});

describe("audit log", () => {
  it("is append-only, even for the admin role", async () => {
    expect(await pgError(admin.db.execute(sql`update audit_log set action = 'x'`))).toMatch(/append-only|permission denied/);
    expect(await pgError(admin.db.execute(sql`delete from audit_log`))).toMatch(/append-only|permission denied/);
  });
});

describe("TOTP", () => {
  it("accepts a current code once and refuses a replay", async () => {
    const totp = new TOTP({ secret: new Secret({ size: 20 }), algorithm: "SHA1", digits: 6, period: 30 });
    const id = randomUUID();
    const code = totp.generate();
    expect(await checkTotp(id, totp, "12345")).toBe(false);
    expect(await checkTotp(id, totp, code)).toBe(true);
    expect(await checkTotp(id, totp, code)).toBe(false);
  });
});
