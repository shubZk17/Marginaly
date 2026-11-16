"use server";

import { loopDetectorConfigSchema, usdToMicro } from "@marginly/shared";
import { encryptSecret, newWrappedDek, randomToken } from "@marginly/shared/crypto";
import { isUuid, rows, sql } from "@marginly/shared/db/client";
import { invalidateProjectKey } from "@marginly/shared/project-auth";
import { invalidateProjectConfig } from "@marginly/shared/project-config";
import { validateOutboundUrl } from "@marginly/shared/ssrf";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { audit, currentProject, destroySession, inWorkspace, mintProjectKey, PROJECT_COOKIE, requireSession, requireWriter, WORKSPACE_COOKIE } from "../auth";
import { isProd, kms, redis } from "../db";

const DELETED_PROJECTS_KEY = "deleted-projects";

export interface ActionState {
  error?: string;
  ok?: string;
  /** A freshly minted secret, shown exactly once. */
  secret?: string;
}

const cookieOpts = () => ({ httpOnly: true, sameSite: "lax" as const, secure: isProd(), path: "/", maxAge: 31_536_000 });

export async function switchWorkspaceAction(workspaceId: string): Promise<void> {
  const s = await requireSession();
  if (!s.workspaces.some((w) => w.id === workspaceId)) return;
  const jar = await cookies();
  jar.set(WORKSPACE_COOKIE, workspaceId, cookieOpts());
  jar.delete(PROJECT_COOKIE);
  redirect("/app/overview");
}

export async function switchProjectAction(projectId: string): Promise<void> {
  if (!isUuid(projectId)) return;
  await requireSession();
  (await cookies()).set(PROJECT_COOKIE, projectId, cookieOpts());
  revalidatePath("/app", "layout");
}

export async function createProjectAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const name = String(form.get("name") ?? "").trim().slice(0, 80);
  const env = form.get("env") === "staging" ? "staging" : "prod";
  if (!name) return { error: "Give the project a name." };
  const [p] = await inWorkspace(s, async (tx) => {
    const created = await rows<{ id: string }>(tx, sql`insert into projects (workspace_id, name, env) values (${s.workspaceId}, ${name}, ${env}) returning id`);
    await audit(tx, s, "project.create", created[0]!.id, { name, env });
    return created;
  });
  (await cookies()).set(PROJECT_COOKIE, p!.id, cookieOpts());
  revalidatePath("/app", "layout");
  return { ok: `Project "${name}" created.` };
}

/** Create a key for the current project. The plaintext appears in the response once and is never stored. */
export async function createKeyAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const project = await currentProject();
  const name = String(form.get("name") ?? "").trim().slice(0, 60) || "default";
  const key = await inWorkspace(s, async (tx) => {
    const k = await mintProjectKey(tx, s.workspaceId, project.id, project.env, name);
    await audit(tx, s, "key.create", project.id, { name });
    return k;
  });
  revalidatePath("/app/connections");
  return { secret: key, ok: "Key created. Copy it now: it will not be shown again." };
}

export async function revokeKeyAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  const hashes = await inWorkspace(s, async (tx) => {
    const res = await rows<{ key_hash: string }>(tx, sql`update project_keys set revoked_at = now() where id = ${id} and revoked_at is null returning key_hash`);
    await audit(tx, s, "key.revoke", id);
    return res;
  });
  for (const h of hashes) await invalidateProjectKey(redis(), h.key_hash);
  revalidatePath("/app/connections");
}

/** Rotate = mint a replacement and revoke the old key in one step. */
export async function rotateKeyAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const id = String(form.get("id"));
  if (!isUuid(id)) return { error: "Unknown key." };
  const project = await currentProject();
  const result = await inWorkspace(s, async (tx) => {
    const [old] = await rows<{ key_hash: string; name: string }>(
      tx,
      sql`update project_keys set revoked_at = now() where id = ${id} and project_id = ${project.id} and revoked_at is null returning key_hash, name`,
    );
    if (!old) return null;
    const key = await mintProjectKey(tx, s.workspaceId, project.id, project.env, old.name);
    await audit(tx, s, "key.rotate", id);
    return { key, oldHash: old.key_hash };
  });
  if (!result) return { error: "That key is already revoked." };
  await invalidateProjectKey(redis(), result.oldHash);
  revalidatePath("/app/connections");
  return { secret: result.key, ok: "Key rotated. The old key stops working within about a minute." };
}

/** Save a provider API key for gateway mode: envelope-encrypted, never returned, never logged. */
export async function saveProviderKeyAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const project = await currentProject();
  const provider = String(form.get("provider"));
  const apiKey = String(form.get("apiKey") ?? "").trim();
  if (!["openai", "anthropic", "gemini"].includes(provider)) return { error: "Unknown provider." };
  if (apiKey.length < 12 || apiKey.length > 512) return { error: "That does not look like a provider API key." };
  await inWorkspace(s, async (tx) => {
    let [ws] = await rows<{ wrapped_dek: string | null }>(tx, sql`select wrapped_dek from workspaces where id = ${s.workspaceId} for update`);
    if (!ws?.wrapped_dek) {
      const wrapped = await newWrappedDek(kms());
      await tx.execute(sql`update workspaces set wrapped_dek = ${wrapped} where id = ${s.workspaceId}`);
      ws = { wrapped_dek: wrapped };
    }
    const sealed = await encryptSecret(kms(), ws.wrapped_dek!, apiKey);
    await tx.execute(sql`
      insert into provider_connections (workspace_id, project_id, provider, encrypted_key, key_hint)
      values (${s.workspaceId}, ${project.id}, ${provider}, ${sealed}, ${apiKey.slice(-4)})
      on conflict (project_id, provider) do update set encrypted_key = excluded.encrypted_key, key_hint = excluded.key_hint, created_at = now()`);
    await audit(tx, s, "provider_key.save", project.id, { provider });
  });
  await redis().del(`gwk:${project.id}:${provider}`).catch(() => undefined);
  revalidatePath("/app/connections");
  return { ok: "Provider key saved and encrypted. It cannot be viewed again, only replaced." };
}

export async function deleteProviderKeyAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const project = await currentProject();
  const provider = String(form.get("provider"));
  await inWorkspace(s, async (tx) => {
    await tx.execute(sql`delete from provider_connections where project_id = ${project.id} and provider = ${provider}`);
    await audit(tx, s, "provider_key.delete", project.id, { provider });
  });
  await redis().del(`gwk:${project.id}:${provider}`).catch(() => undefined);
  revalidatePath("/app/connections");
}

export async function addChannelAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const kind = String(form.get("kind"));
  const target = String(form.get("target") ?? "").trim();
  if (!["email", "slack", "webhook"].includes(kind)) return { error: "Pick a channel type." };
  let secret: string | null = null;
  if (kind === "email") {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target) || target.length > 254) return { error: "Enter a valid email address." };
  } else {
    try {
      const url = validateOutboundUrl(target, { allowPrivate: process.env.ALLOW_PRIVATE_WEBHOOKS === "1" });
      if (kind === "slack" && url.protocol !== "https:") return { error: "Slack webhook URLs must be https." };
    } catch (err) {
      return { error: `That URL is not allowed: ${(err as Error).message}.` };
    }
    if (kind === "webhook") secret = `whsec_${randomToken(24)}`;
  }
  await inWorkspace(s, async (tx) => {
    await tx.execute(sql`insert into alert_channels (workspace_id, kind, target, secret) values (${s.workspaceId}, ${kind}, ${target}, ${secret})`);
    await audit(tx, s, "alert_channel.create", null, { kind });
  });
  revalidatePath("/app/settings");
  return secret
    ? { secret, ok: "Webhook added. Copy the signing secret now: it will not be shown again." }
    : { ok: "Channel added." };
}

export async function deleteChannelAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  await inWorkspace(s, async (tx) => {
    await tx.execute(sql`delete from alert_channels where id = ${id}`);
    await audit(tx, s, "alert_channel.delete", id);
  });
  revalidatePath("/app/settings");
}

export async function saveDetectorAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const project = await currentProject();
  let floorCostMicro: string;
  try {
    floorCostMicro = usdToMicro(String(form.get("floorCostUsd") ?? "1")).toString();
  } catch {
    return { error: "Enter the cost floor as a dollar amount." };
  }
  const parsed = loopDetectorConfigSchema.safeParse({
    enabled: form.get("enabled") === "on",
    multiplier: Number(form.get("multiplier")),
    floorCostMicro,
    floorRequests: Number(form.get("floorRequests")),
    autoBlock: form.get("autoBlock") === "on",
    blockMinutes: Number(form.get("blockMinutes")),
  });
  if (!parsed.success) return { error: `${parsed.error.issues[0]?.path.join(".")}: ${parsed.error.issues[0]?.message}` };
  await inWorkspace(s, async (tx) => {
    await tx.execute(sql`update projects set settings = jsonb_set(settings, '{loopDetector}', ${JSON.stringify(parsed.data)}::jsonb) where id = ${project.id}`);
    await audit(tx, s, "loop_detector.update", project.id, parsed.data);
  });
  await invalidateProjectConfig(redis(), project.id);
  revalidatePath("/app/budgets");
  return { ok: "Runaway-loop detector saved." };
}

export async function renameWorkspaceAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const name = String(form.get("name") ?? "").trim().slice(0, 120);
  if (!name) return { error: "Name cannot be empty." };
  await inWorkspace(s, async (tx) => {
    await tx.execute(sql`update workspaces set name = ${name} where id = ${s.workspaceId}`);
    await audit(tx, s, "workspace.rename", s.workspaceId, { name });
  });
  revalidatePath("/app", "layout");
  return { ok: "Saved." };
}

/**
 * Permanently delete the workspace: config and rollups cascade from the workspaces row;
 * raw events and rollups (no foreign key, they are partitioned / high-volume) are deleted explicitly.
 */
export async function deleteWorkspaceAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  if (s.role !== "owner") return { error: "Only an owner can delete the workspace." };
  if (String(form.get("confirm") ?? "").trim() !== s.workspaceName) return { error: "Type the workspace name exactly to confirm." };
  const { keys: hashes, projectIds } = await inWorkspace(s, async (tx) => {
    const keys = await rows<{ key_hash: string }>(tx, sql`select key_hash from project_keys`);
    const projectIds = (await rows<{ id: string }>(tx, sql`select id from projects`)).map((p) => p.id);
    await tx.execute(sql`delete from rollup_hourly where workspace_id = ${s.workspaceId}`);
    await tx.execute(sql`delete from rollup_daily where workspace_id = ${s.workspaceId}`);
    await tx.execute(sql`delete from workspaces where id = ${s.workspaceId}`);
    return { keys, projectIds };
  });
  // Raw events are append-only for the app role, so the worker's maintenance job (system role)
  // deletes them for the projects queued here.
  if (projectIds.length) await redis().sadd(DELETED_PROJECTS_KEY, ...projectIds).catch(() => undefined);
  for (const h of hashes) await invalidateProjectKey(redis(), h.key_hash);
  if (s.workspaces.length <= 1) {
    await destroySession();
    redirect("/");
  }
  (await cookies()).delete(WORKSPACE_COOKIE);
  redirect("/app/overview");
}
