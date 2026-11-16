import { GitHub, Google } from "arctic";
import { appUrl } from "./db";

export type OAuthProvider = "google" | "github";

export function oauthEnabled(): { google: boolean; github: boolean } {
  return {
    google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    github: Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
  };
}

const callback = (p: OAuthProvider) => `${appUrl()}/api/auth/${p}/callback`;

export const google = () => new Google(process.env.GOOGLE_CLIENT_ID!, process.env.GOOGLE_CLIENT_SECRET!, callback("google"));
export const github = () => new GitHub(process.env.GITHUB_CLIENT_ID!, process.env.GITHUB_CLIENT_SECRET!, callback("github"));

export interface OAuthProfile {
  providerUserId: string;
  email: string;
  name: string;
}

/** Fetch the user's identity. Only provider-verified email addresses are accepted. */
export async function fetchProfile(provider: OAuthProvider, accessToken: string): Promise<OAuthProfile | null> {
  const get = async (url: string) => {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json", "user-agent": "marginly" },
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok ? ((await res.json()) as unknown) : null;
  };
  if (provider === "google") {
    const u = (await get("https://openidconnect.googleapis.com/v1/userinfo")) as { sub?: string; email?: string; email_verified?: boolean; name?: string } | null;
    if (!u?.sub || !u.email || !u.email_verified) return null;
    return { providerUserId: u.sub, email: u.email.toLowerCase(), name: u.name ?? "" };
  }
  const u = (await get("https://api.github.com/user")) as { id?: number; name?: string | null; login?: string } | null;
  const emails = (await get("https://api.github.com/user/emails")) as { email: string; primary: boolean; verified: boolean }[] | null;
  const primary = emails?.find((e) => e.primary && e.verified) ?? emails?.find((e) => e.verified);
  if (!u?.id || !primary) return null;
  return { providerUserId: String(u.id), email: primary.email.toLowerCase(), name: u.name ?? u.login ?? "" };
}
