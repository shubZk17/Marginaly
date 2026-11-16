import { hash, verify } from "@node-rs/argon2";
import { generateProjectKey, newWrappedDek, randomToken, sha256Hex } from "@marginly/shared/crypto";
import { isUuid, rows, sql, type Tx } from "@marginly/shared/db/client";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { database, isProd, kms } from "./db";

export const SESSION_COOKIE = "mg_session";
export const WORKSPACE_COOKIE = "mg_ws";
export const PROJECT_COOKIE = "mg_project";
export const VIEW_AS_COOKIE = "mg_viewas";
const SESSION_DAYS = 30;

// Argon2id with the library defaults (m=19 MiB, t=2, p=1): the OWASP baseline.
export const hashPassword = (password: string) => hash(password);
export const verifyPassword = (hashed: string, password: string) => verify(hashed, password).catch(() => false);

export interface Session {
  /** Null while an admin is viewing as the customer. */
  userId: string | null;
  email: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  role: "owner" | "admin" | "member" | "viewer";
  /** True for "view as customer" and for viewer-role members: every mutation is refused. */
  readOnly: boolean;
  viewAs: { adminId: string; expiresAt: Date } | null;
  workspaces: { id: string; name: string }[];
}

export async function createSession(userId: string): Promise<void> {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  await database().db.execute(sql`insert into sessions (token_hash, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, ${expires.toISOString()}::timestamptz)`);
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: isProd(), path: "/", expires });
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await database().db.execute(sql`delete from sessions where token_hash = ${sha256Hex(token)}`);
  for (const name of [SESSION_COOKIE, WORKSPACE_COOKIE, PROJECT_COOKIE]) jar.delete(name);
}

/** The current session, or null. Cached for the duration of one request. */
export const getSession = cache(async (): Promise<Session | null> => {
  const jar = await cookies();

  // "View as customer": a short-lived, read-only token minted in the admin console. Each request is audited by the DB function.
  const viewAs = jar.get(VIEW_AS_COOKIE)?.value;
  if (viewAs) {
    const path = (await headers()).get("x-mg-path") ?? "";
    const [v] = await rows<{ workspace_id: string; admin_id: string; expires_at: Date }>(
      database().db,
      sql`select * from redeem_view_as_token(${sha256Hex(viewAs)}, ${path})`,
    );
    if (v) {
      const [ws] = await database().withWorkspace(v.workspace_id, (tx) => rows<{ name: string }>(tx, sql`select name from workspaces where id = ${v.workspace_id}`));
      return {
        userId: null, email: "admin (view as customer)", name: "Marginly support", workspaceId: v.workspace_id,
        workspaceName: ws?.name ?? "", role: "viewer", readOnly: true, viewAs: { adminId: v.admin_id, expiresAt: v.expires_at },
        workspaces: [{ id: v.workspace_id, name: ws?.name ?? "" }],
      };
    }
  }

  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const [user] = await rows<{ id: string; email: string; name: string }>(
    database().db,
    sql`select u.id, u.email, u.name from sessions s join users u on u.id = s.user_id
         where s.token_hash = ${sha256Hex(token)} and s.expires_at > now()`,
  );
  if (!user) return null;
  const memberships = await database().withUser(user.id, (tx) =>
    rows<{ id: string; name: string; role: Session["role"] }>(
      tx,
      sql`select w.id, w.name, m.role from workspace_members m join workspaces w on w.id = m.workspace_id
           where m.user_id = ${user.id} order by m.created_at`,
    ),
  );
  if (!memberships.length) return null;
  const wanted = jar.get(WORKSPACE_COOKIE)?.value;
  const current = memberships.find((m) => m.id === wanted) ?? memberships[0]!;
  return {
    userId: user.id, email: user.email, name: user.name, workspaceId: current.id, workspaceName: current.name, role: current.role,
    readOnly: current.role === "viewer", viewAs: null, workspaces: memberships.map((m) => ({ id: m.id, name: m.name })),
  };
});

export async function requireSession(): Promise<Session> {
  const s = await getSession();
  if (!s) redirect("/login");
  return s;
}

export class ReadOnlyError extends Error {
  constructor() {
    super("This session is read-only");
    this.name = "ReadOnlyError";
  }
}

/** For every mutation. Refuses view-as-customer and viewer sessions. */
export async function requireWriter(): Promise<Session & { userId: string }> {
  const s = await requireSession();
  if (s.readOnly || !s.userId) throw new ReadOnlyError();
  return s as Session & { userId: string };
}

/** Run `fn` inside the current workspace's RLS scope. */
export async function inWorkspace<T>(s: Session, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return database().withWorkspace(s.workspaceId, fn, s.userId ?? undefined);
}

export interface ProjectRef {
  id: string;
  name: string;
  env: "prod" | "staging";
  firstEventAt: Date | null;
  lastEventAt: Date | null;
}

export const listProjects = cache(async (): Promise<ProjectRef[]> => {
  const s = await requireSession();
  const res = await inWorkspace(s, (tx) =>
    rows<{ id: string; name: string; env: "prod" | "staging"; first_event_at: Date | null; last_event_at: Date | null }>(
      tx,
      sql`select id, name, env, first_event_at, last_event_at from projects order by created_at`,
    ),
  );
  return res.map((p) => ({ id: p.id, name: p.name, env: p.env, firstEventAt: p.first_event_at, lastEventAt: p.last_event_at }));
});

/** The selected project (cookie), validated against the current workspace. */
export const currentProject = cache(async (): Promise<ProjectRef> => {
  const projects = await listProjects();
  if (!projects.length) redirect("/app/onboarding");
  const wanted = (await cookies()).get(PROJECT_COOKIE)?.value;
  return projects.find((p) => p.id === wanted) ?? projects[0]!;
});

export async function audit(tx: Tx, s: Session, action: string, target: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  await tx.execute(sql`insert into audit_log (workspace_id, actor_type, actor_id, action, target, detail)
                       values (${s.workspaceId}, 'user', ${s.userId}, ${action}, ${target}, ${JSON.stringify(detail)}::jsonb)`);
}

const DISPOSABLE = /@(mailinator|guerrillamail|10minutemail|tempmail|temp-mail|yopmail|trashmail|sharklasers|getnada|dispostable|maildrop)\./i;

export function isDisposableEmail(email: string): boolean {
  return DISPOSABLE.test(email);
}

/**
 * Create a user's first workspace with a default production project. Runs with the new
 * workspace id as RLS context (the insert policy requires id = app.workspace_id).
 */
export async function createWorkspaceFor(userId: string, email: string, name: string): Promise<{ workspaceId: string; projectId: string }> {
  const workspaceId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const wrappedDek = await newWrappedDek(kms());
  await database().withWorkspace(
    workspaceId,
    async (tx) => {
      await tx.execute(sql`insert into workspaces (id, name, wrapped_dek, signup_email_domain, trial_ends_at)
                           values (${workspaceId}, ${name}, ${wrappedDek}, ${email.split("@")[1] ?? null}, now() + interval '14 days')`);
      await tx.execute(sql`insert into workspace_members (workspace_id, user_id, role) values (${workspaceId}, ${userId}, 'owner')`);
      await tx.execute(sql`insert into projects (id, workspace_id, name, env) values (${projectId}, ${workspaceId}, 'Production', 'prod')`);
      await tx.execute(sql`insert into alert_channels (workspace_id, kind, target) values (${workspaceId}, 'email', ${email})`);
      await tx.execute(sql`insert into audit_log (workspace_id, actor_type, actor_id, action, target)
                           values (${workspaceId}, 'user', ${userId}, 'workspace.create', ${workspaceId})`);
    },
    userId,
  );
  return { workspaceId, projectId };
}

/** Mint a project key. The plaintext is returned once and never stored. */
export async function mintProjectKey(tx: Tx, workspaceId: string, projectId: string, env: "prod" | "staging", name: string): Promise<string> {
  const { key, hash: keyHash, prefix } = generateProjectKey(env);
  await tx.execute(sql`insert into project_keys (workspace_id, project_id, name, key_hash, prefix)
                       values (${workspaceId}, ${projectId}, ${name}, ${keyHash}, ${prefix})`);
  return key;
}

export { isUuid };
