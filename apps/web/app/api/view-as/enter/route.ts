import { sha256Hex } from "@marginly/shared/crypto";
import { rows, sql } from "@marginly/shared/db/client";
import { NextResponse, type NextRequest } from "next/server";
import { VIEW_AS_COOKIE } from "@/lib/server/auth";
import { database, isProd } from "@/lib/server/db";

/**
 * Opens a "view as customer" session from the link the admin console mints. The token is
 * short-lived; redeeming it is audited by the DB function, and every later page view is too.
 */
export async function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token") ?? "";
  if (!token || token.length > 128) return new NextResponse("Not found", { status: 404 });
  const [v] = await rows<{ expires_at: Date }>(database().db, sql`select expires_at from redeem_view_as_token(${sha256Hex(token)}, '/api/view-as/enter')`);
  if (!v) return new NextResponse("This view-as link is invalid or has expired.", { status: 404 });
  // Relative redirect: drops the token from the address bar and history.
  const res = new NextResponse(null, { status: 303, headers: { location: "/app/overview" } });
  res.cookies.set(VIEW_AS_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: isProd(), path: "/", expires: v.expires_at });
  return res;
}
