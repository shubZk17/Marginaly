"use server";

import { loginSchema, signupSchema } from "@marginly/shared";
import { rows, sql } from "@marginly/shared/db/client";
import { redirect } from "next/navigation";
import { createSession, createWorkspaceFor, destroySession, hashPassword, verifyPassword } from "@/lib/server/auth";
import { database } from "@/lib/server/db";
import { rateLimited } from "@/lib/server/rate-limit";

export interface AuthState {
  error?: string;
  fields?: Record<string, string>;
}

// Verifying against a dummy hash keeps response time the same whether or not the email exists.
let dummyHash: Promise<string> | undefined;

export async function signupAction(_prev: AuthState, form: FormData): Promise<AuthState> {
  if (await rateLimited("signup", 5)) return { error: "Too many attempts. Wait a minute and try again." };
  const fields = { name: String(form.get("name") ?? ""), email: String(form.get("email") ?? ""), workspace: String(form.get("workspace") ?? "") };
  const parsed = signupSchema.safeParse({ ...fields, password: form.get("password") });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the form and try again.", fields };
  const { name, email, password, workspace } = parsed.data;

  const passwordHash = await hashPassword(password);
  const [user] = await rows<{ id: string }>(
    database().db,
    sql`insert into users (email, name, password_hash) values (${email}, ${name}, ${passwordHash}) on conflict (email) do nothing returning id`,
  );
  if (!user) return { error: "An account with this email already exists. Log in instead.", fields };
  await createWorkspaceFor(user.id, email, workspace);
  await createSession(user.id);
  redirect("/app/onboarding");
}

export async function loginAction(_prev: AuthState, form: FormData): Promise<AuthState> {
  if (await rateLimited("login", 10)) return { error: "Too many attempts. Wait a minute and try again." };
  const fields = { email: String(form.get("email") ?? "") };
  const parsed = loginSchema.safeParse({ email: form.get("email"), password: form.get("password") });
  if (!parsed.success) return { error: "Enter your email and password.", fields };
  const [user] = await rows<{ id: string; password_hash: string | null }>(
    database().db,
    sql`select id, password_hash from users where email = ${parsed.data.email}`,
  );
  const ok = await verifyPassword(user?.password_hash ?? (await (dummyHash ??= hashPassword("not-a-real-password"))), parsed.data.password);
  if (!user || !user.password_hash || !ok) return { error: "Wrong email or password.", fields };
  await createSession(user.id);
  redirect("/app/overview");
}

export async function logoutAction(): Promise<void> {
  await destroySession();
  redirect("/");
}
