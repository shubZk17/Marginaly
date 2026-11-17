"use server";

import { PROVIDERS, usdAmountSchema, usdToMicro } from "@marginly/shared";
import { randomToken, sha256Hex } from "@marginly/shared/crypto";
import { isUuid, rows, sql } from "@marginly/shared/db/client";
import { invalidateProjectKey } from "@marginly/shared/project-auth";
import { deadLetterQueue, ingestQueue } from "@marginly/shared/queue";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  adminAudit, adminDb, checkTotp, createAdminSession, destroyAdminSession, getAdmin, openTotp, requireAdmin, totpFor,
} from "../admin-auth";
import { hashPassword, verifyPassword } from "../auth";
import { appUrl, redis } from "../db";
import { rateLimited } from "../rate-limit";
import type { ActionState } from "./workspace";

let dummyHash: Promise<string> | null = null;
const first = (e: z.ZodError) => `${e.issues[0]?.path.join(".") || "input"}: ${e.issues[0]?.message}`;

// ---------------------------------------------------------------- sign-in

export async function adminLoginAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  if (await rateLimited("admin-login", 5)) return { error: "Too many attempts. Wait a minute and try again." };
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const [a] = await rows<{ id: string; password_hash: string }>(adminDb(), sql`select id, password_hash from admin_users where email = ${email} and not disabled`);
  // Verify even for unknown emails so timing does not reveal which admins exist.
  const ok = await verifyPassword(a?.password_hash ?? (await (dummyHash ??= hashPassword(randomToken()))), password);
  if (!a || !ok) return { error: "Wrong email or password." };
  await createAdminSession(a.id);
  redirect("/admin/totp");
}

/** Second step of every sign-in. On the first sign-in it also enrolls the authenticator. */
export async function adminTotpAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await getAdmin();
  if (!admin) redirect("/admin/login");
  if (await rateLimited("admin-totp", 10)) return { error: "Too many attempts. Wait a minute and try again." };
  const code = String(form.get("code") ?? "").replace(/\s/g, "");
  const [row] = await rows<{ totp_secret: string | null }>(adminDb(), sql`select totp_secret from admin_users where id = ${admin.id}`);
  if (!row?.totp_secret) return { error: "Enrollment expired. Reload the page." };
  if (!(await checkTotp(admin.id, totpFor(admin.email, await openTotp(row.totp_secret)), code))) return { error: "That code is not valid. Check your device clock and try again." };
  await adminDb().transaction(async (tx) => {
    if (!admin.totpEnabled) await tx.execute(sql`update admin_users set totp_enabled = true where id = ${admin.id}`);
    await tx.execute(sql`update admin_sessions set totp_verified = true where id = ${admin.sessionId}`);
    await tx.execute(sql`insert into audit_log (actor_type, actor_id, action, target) values ('admin', ${admin.id}, ${admin.totpEnabled ? "admin.login" : "admin.totp_enrolled"}, ${admin.email})`);
  });
  redirect("/admin");
}

export async function adminLogoutAction(): Promise<void> {
  await destroyAdminSession();
  redirect("/admin/login");
}

// ---------------------------------------------------------------- workspace actions

async function dropKeyCache(hashes: { h: string }[]): Promise<void> {
  await Promise.all(hashes.map((r) => invalidateProjectKey(redis(), r.h)));
}

function wsFrom(form: FormData): string {
  const id = String(form.get("workspaceId") ?? "");
  if (!isUuid(id)) throw new Error("bad workspace id");
  return id;
}

export async function setStatusAction(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const ws = wsFrom(form);
  const status = form.get("status") === "active" ? "active" : "suspended";
  const reason = String(form.get("reason") ?? "").slice(0, 280) || null;
  await dropKeyCache(await rows<{ h: string }>(adminDb(), sql`select h from admin_set_status(${admin.id}, ${ws}, ${status}, ${reason}) as h`));
  revalidatePath(`/admin/workspaces/${ws}`);
}

export async function setKeysDisabledAction(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const ws = wsFrom(form);
  const disabled = form.get("disabled") === "true";
  await dropKeyCache(await rows<{ h: string }>(adminDb(), sql`select h from admin_set_keys_disabled(${admin.id}, ${ws}, ${disabled}, ${null}) as h`));
  revalidatePath(`/admin/workspaces/${ws}`);
}

export async function setLimitsAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const ws = wsFrom(form);
  const parsed = z.object({ quota: z.coerce.number().int().min(0).max(1e12), rate: z.coerce.number().int().min(1).max(1_000_000) })
    .safeParse({ quota: form.get("quota"), rate: form.get("rate") });
  if (!parsed.success) return { error: first(parsed.error) };
  // The collector reads limits through the key cache; drop it so the new limits apply now.
  await dropKeyCache(await rows<{ h: string }>(adminDb(), sql`select h from admin_set_limits(${admin.id}, ${ws}, ${parsed.data.quota}, ${parsed.data.rate}) as h`));
  revalidatePath(`/admin/workspaces/${ws}`);
  return { ok: "Limits saved." };
}

export async function extendTrialAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const ws = wsFrom(form);
  const days = z.coerce.number().int().min(1).max(365).safeParse(form.get("days"));
  if (!days.success) return { error: "Days must be between 1 and 365." };
  const [r] = await rows<{ t: Date }>(adminDb(), sql`select admin_extend_trial(${admin.id}, ${ws}, ${days.data}) as t`);
  revalidatePath(`/admin/workspaces/${ws}`);
  return { ok: `Trial now ends ${r!.t.toISOString().slice(0, 10)}.` };
}

/** Mint a 30-minute read-only token and return the link that opens the customer app with it. */
export async function viewAsAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const ws = wsFrom(form);
  const token = randomToken();
  await adminDb().execute(sql`select admin_create_view_as(${admin.id}, ${ws}, ${sha256Hex(token)}, 30)`);
  // Shown once, like any secret: anyone with the link can view this workspace until it expires.
  return { ok: "Open this link in a new tab. It expires in 30 minutes.", secret: `${appUrl()}/api/view-as/enter?token=${encodeURIComponent(token)}` };
}

// ---------------------------------------------------------------- platform

export async function replayDlqAction(): Promise<void> {
  const admin = await requireAdmin();
  const dlq = deadLetterQueue(redis());
  const ingest = ingestQueue(redis());
  let replayed = 0;
  for (const job of await dlq.getJobs(["wait", "delayed"], 0, 999)) {
    if (!job) continue;
    const { workspaceId, projectId, receivedAt, events } = job.data;
    // Safe to replay: events carry their event_id, so anything already stored is deduplicated.
    await ingest.add("batch", { workspaceId, projectId, receivedAt, events });
    await job.remove();
    replayed++;
  }
  await adminAudit(admin, "admin.dlq.replay", null, { jobs: replayed });
  revalidatePath("/admin");
}

export async function addPriceAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const parsed = z.object({
    provider: z.enum(PROVIDERS), model: z.string().trim().toLowerCase().min(1).max(128),
    input: usdAmountSchema, output: usdAmountSchema, cached: usdAmountSchema,
    effectiveFrom: z.string().trim().max(40).optional(), note: z.string().trim().max(280).optional(),
  }).safeParse({
    provider: form.get("provider"), model: form.get("model"), input: form.get("input"), output: form.get("output"),
    cached: form.get("cached") || "0", effectiveFrom: form.get("effectiveFrom") || undefined, note: form.get("note") || undefined,
  });
  if (!parsed.success) return { error: first(parsed.error) };
  const p = parsed.data;
  const from = p.effectiveFrom ? new Date(`${p.effectiveFrom}Z`) : new Date();
  if (Number.isNaN(from.getTime())) return { error: "Effective from must be a date and time (UTC)." };
  const verified = form.get("verified") === "on";
  const res = await rows(adminDb(), sql`
    insert into price_table (provider, model, input_micro_per_mtok, output_micro_per_mtok, cached_micro_per_mtok, effective_from, verified, note)
    values (${p.provider}, ${p.model}, ${usdToMicro(p.input)}, ${usdToMicro(p.output)}, ${usdToMicro(p.cached)}, ${from.toISOString()}::timestamptz, ${verified}, ${p.note ?? null})
    on conflict (provider, model, effective_from) do nothing returning id`);
  if (!res.length) return { error: "A price for that model with the same effective time already exists." };
  await adminAudit(admin, "admin.price.add", `${p.provider}/${p.model}`, { input: p.input, output: p.output, cached: p.cached, effective_from: from, verified });
  revalidatePath("/admin/prices");
  return { ok: `Price for ${p.provider}/${p.model} added, effective ${from.toISOString()}. Services pick it up within 30 seconds.` };
}

export async function togglePriceVerifiedAction(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  const [r] = await rows<{ verified: boolean; k: string }>(adminDb(), sql`update price_table set verified = not verified where id = ${id} returning verified, provider || '/' || model as k`);
  if (r) await adminAudit(admin, r.verified ? "admin.price.verify" : "admin.price.unverify", r.k);
  revalidatePath("/admin/prices");
}

export async function saveFlagAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const parsed = z.object({ key: z.string().trim().regex(/^[a-z0-9_.-]{2,64}$/, "lowercase letters, digits, _ . -"), description: z.string().trim().max(280) })
    .safeParse({ key: form.get("key"), description: form.get("description") ?? "" });
  if (!parsed.success) return { error: first(parsed.error) };
  await adminDb().execute(sql`insert into feature_flags (key, description) values (${parsed.data.key}, ${parsed.data.description})
                              on conflict (key) do update set description = excluded.description, updated_at = now()`);
  await adminAudit(admin, "admin.flag.save", parsed.data.key, { description: parsed.data.description });
  revalidatePath("/admin/settings");
  return { ok: `Flag ${parsed.data.key} saved (off until you turn it on).` };
}

export async function toggleFlagAction(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const key = String(form.get("key") ?? "");
  const [r] = await rows<{ enabled: boolean }>(adminDb(), sql`update feature_flags set enabled = not enabled, updated_at = now() where key = ${key} returning enabled`);
  if (r) await adminAudit(admin, r.enabled ? "admin.flag.enable" : "admin.flag.disable", key);
  revalidatePath("/admin/settings");
}

export async function createBannerAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const parsed = z.object({ message: z.string().trim().min(1).max(280), level: z.enum(["info", "warning"]) })
    .safeParse({ message: form.get("message"), level: form.get("level") });
  if (!parsed.success) return { error: first(parsed.error) };
  const [r] = await rows<{ id: string }>(adminDb(), sql`insert into announcements (message, level) values (${parsed.data.message}, ${parsed.data.level}) returning id`);
  await adminAudit(admin, "admin.banner.create", r!.id, parsed.data);
  revalidatePath("/admin/settings");
  return { ok: "Banner is live for every customer." };
}

export async function toggleBannerAction(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  const [r] = await rows<{ active: boolean }>(adminDb(), sql`update announcements set active = not active where id = ${id} returning active`);
  if (r) await adminAudit(admin, r.active ? "admin.banner.show" : "admin.banner.hide", id);
  revalidatePath("/admin/settings");
}
