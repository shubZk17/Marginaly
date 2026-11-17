import { randomToken, sha256Hex } from "@marginly/shared/crypto";
import { rows, sql } from "@marginly/shared/db/client";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { Secret, TOTP } from "otpauth";
import { cache } from "react";
import { adminDatabase, isProd, kms, redis } from "./db";

/**
 * Admin console auth, fully separate from customer sessions: its own table, its own cookie
 * (host-only on ADMIN_HOST and scoped to /admin, so it never reaches the customer app), and
 * a TOTP second factor on every session. TOTP secrets are stored wrapped by the KMS.
 */
export const ADMIN_COOKIE = "mg_admin";
const SESSION_HOURS = 12;

export interface Admin {
  id: string;
  email: string;
  sessionId: string;
  totpEnabled: boolean;
  totpVerified: boolean;
}

export const adminDb = () => adminDatabase().db;

export function totpFor(email: string, base32: string): TOTP {
  return new TOTP({ issuer: "Marginly Admin", label: email, algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(base32) });
}

export const newTotpSecret = () => new Secret({ size: 20 }).base32;
export const sealTotp = async (base32: string) => kms().wrapKey(Buffer.from(base32, "utf8"));
export const openTotp = async (sealed: string) => (await kms().unwrapKey(sealed)).toString("utf8");

/**
 * Check a 6-digit code (one step of clock drift allowed) and refuse a code that was already
 * used, so an observed code cannot be replayed within its window.
 */
export async function checkTotp(adminId: string, totp: TOTP, code: string): Promise<boolean> {
  if (!/^\d{6}$/.test(code)) return false;
  const delta = totp.validate({ token: code, window: 1 });
  if (delta === null) return false;
  const step = Math.floor(Date.now() / 30_000) + delta;
  const fresh = await redis().set(`admtotp:${adminId}:${step}`, "1", "EX", 120, "NX").catch(() => "OK");
  return fresh === "OK";
}

/** The TOTP secret to enroll, created once. Only call after getAdmin() for that same admin. */
export async function ensureTotpSecret(adminId: string): Promise<string> {
  const [row] = await rows<{ totp_secret: string | null }>(adminDb(), sql`select totp_secret from admin_users where id = ${adminId}`);
  if (row?.totp_secret) return openTotp(row.totp_secret);
  await adminDb().execute(sql`update admin_users set totp_secret = ${await sealTotp(newTotpSecret())} where id = ${adminId} and totp_secret is null`);
  const [again] = await rows<{ totp_secret: string }>(adminDb(), sql`select totp_secret from admin_users where id = ${adminId}`);
  return openTotp(again!.totp_secret); // re-read: a concurrent first visit may have won the race
}

export async function createAdminSession(adminId: string): Promise<void> {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_HOURS * 3_600_000);
  await adminDb().execute(sql`insert into admin_sessions (token_hash, admin_id, expires_at) values (${sha256Hex(token)}, ${adminId}, ${expires.toISOString()}::timestamptz)`);
  (await cookies()).set(ADMIN_COOKIE, token, { httpOnly: true, sameSite: "strict", secure: isProd(), path: "/admin", expires });
}

export async function destroyAdminSession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(ADMIN_COOKIE)?.value;
  if (token) await adminDb().execute(sql`delete from admin_sessions where token_hash = ${sha256Hex(token)}`);
  jar.delete({ name: ADMIN_COOKIE, path: "/admin" });
}

export const getAdmin = cache(async (): Promise<Admin | null> => {
  if ((await headers()).get("x-mg-admin-host") !== "1") return null; // only on ADMIN_HOST
  const token = (await cookies()).get(ADMIN_COOKIE)?.value;
  if (!token) return null;
  const [a] = await rows<{ id: string; email: string; session_id: string; totp_enabled: boolean; totp_verified: boolean }>(
    adminDb(),
    sql`select a.id, a.email, s.id as session_id, a.totp_enabled, s.totp_verified
          from admin_sessions s join admin_users a on a.id = s.admin_id
         where s.token_hash = ${sha256Hex(token)} and s.expires_at > now() and not a.disabled`,
  );
  return a ? { id: a.id, email: a.email, sessionId: a.session_id, totpEnabled: a.totp_enabled, totpVerified: a.totp_verified } : null;
});

/** For every admin page and action: a live session that has passed TOTP. */
export async function requireAdmin(): Promise<Admin> {
  const a = await getAdmin();
  if (!a) redirect("/admin/login");
  if (!a.totpVerified) redirect("/admin/totp");
  return a;
}

/** Audit entry for admin actions that do not go through an audited DB function. */
export async function adminAudit(admin: Admin, action: string, target: string | null, detail: Record<string, unknown> = {}, workspaceId: string | null = null): Promise<void> {
  await adminDb().execute(sql`insert into audit_log (workspace_id, actor_type, actor_id, action, target, detail)
                              values (${workspaceId}, 'admin', ${admin.id}, ${action}, ${target}, ${JSON.stringify(detail)}::jsonb)`);
}
