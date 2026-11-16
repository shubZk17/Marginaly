import { safeEqual } from "@marginly/shared/crypto";
import { rows, sql } from "@marginly/shared/db/client";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { createSession, createWorkspaceFor } from "@/lib/server/auth";
import { appUrl, database } from "@/lib/server/db";
import { fetchProfile, github, google, oauthEnabled, type OAuthProvider } from "@/lib/server/oauth";

const fail = (reason: string) => NextResponse.redirect(`${appUrl()}/login?error=${reason}`);

export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const provider = (await params).provider as OAuthProvider;
  if ((provider !== "google" && provider !== "github") || !oauthEnabled()[provider]) return fail("oauth_unavailable");

  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const jar = await cookies();
  const expected = jar.get("mg_oauth_state")?.value;
  const verifier = jar.get("mg_oauth_verifier")?.value;
  jar.delete("mg_oauth_state");
  jar.delete("mg_oauth_verifier");
  // The state cookie binds the callback to the browser that started the flow (login CSRF protection).
  if (!code || !state || !expected || !safeEqual(state, expected)) return fail("oauth_state");

  let accessToken: string;
  try {
    const tokens = provider === "google" ? await google().validateAuthorizationCode(code, verifier ?? "") : await github().validateAuthorizationCode(code);
    accessToken = tokens.accessToken();
  } catch {
    return fail("oauth_exchange");
  }
  const profile = await fetchProfile(provider, accessToken);
  if (!profile) return fail("oauth_email");

  const db = database().db;
  let [user] = await rows<{ id: string }>(
    db,
    sql`select u.id from oauth_accounts o join users u on u.id = o.user_id where o.provider = ${provider} and o.provider_user_id = ${profile.providerUserId}`,
  );
  let isNew = false;
  if (!user) {
    // Link to an existing account with the same verified email, or create one.
    [user] = await rows<{ id: string }>(db, sql`select id from users where email = ${profile.email}`);
    if (!user) {
      [user] = await rows<{ id: string }>(db, sql`insert into users (email, name) values (${profile.email}, ${profile.name}) on conflict (email) do update set email = excluded.email returning id`);
      isNew = true;
    }
    await db.execute(sql`insert into oauth_accounts (provider, provider_user_id, user_id) values (${provider}, ${profile.providerUserId}, ${user!.id}) on conflict do nothing`);
  }
  if (isNew) await createWorkspaceFor(user!.id, profile.email, `${profile.name || profile.email.split("@")[0]}'s workspace`);
  await createSession(user!.id);
  return NextResponse.redirect(`${appUrl()}${isNew ? "/app/onboarding" : "/app/overview"}`);
}
