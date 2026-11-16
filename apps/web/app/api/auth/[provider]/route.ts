import { generateCodeVerifier, generateState } from "arctic";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isProd } from "@/lib/server/db";
import { github, google, oauthEnabled, type OAuthProvider } from "@/lib/server/oauth";
import { rateLimited } from "@/lib/server/rate-limit";

export async function GET(_req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const provider = (await params).provider as OAuthProvider;
  if ((provider !== "google" && provider !== "github") || !oauthEnabled()[provider]) {
    return NextResponse.json({ error: "OAuth provider not configured" }, { status: 404 });
  }
  if (await rateLimited("oauth", 20)) return NextResponse.json({ error: "Too many attempts" }, { status: 429 });

  const state = generateState();
  const jar = await cookies();
  const cookie = { httpOnly: true, sameSite: "lax" as const, secure: isProd(), path: "/", maxAge: 600 };
  jar.set("mg_oauth_state", state, cookie);
  let url: URL;
  if (provider === "google") {
    const verifier = generateCodeVerifier();
    jar.set("mg_oauth_verifier", verifier, cookie);
    url = google().createAuthorizationURL(state, verifier, ["openid", "email", "profile"]);
  } else {
    url = github().createAuthorizationURL(state, ["user:email"]);
  }
  return NextResponse.redirect(url);
}
