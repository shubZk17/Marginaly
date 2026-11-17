import { NextResponse } from "next/server";
import { VIEW_AS_COOKIE } from "@/lib/server/auth";
import { appUrl } from "@/lib/server/db";

/** Ends a view-as session (the one POST the read-only gate in proxy.ts lets through) and returns to the admin console. */
export async function POST() {
  const admin = `${new URL(appUrl()).protocol}//${process.env.ADMIN_HOST ?? "admin.localhost:3000"}/admin`;
  const res = new NextResponse(null, { status: 303, headers: { location: admin } });
  res.cookies.delete(VIEW_AS_COOKIE);
  return res;
}
