import { NextResponse, type NextRequest } from "next/server";

/**
 * Request gate (runs before every route):
 *  1. Admin isolation: the admin console answers only on ADMIN_HOST, and that host serves nothing else.
 *     An optional IP allowlist applies to it.
 *  2. CSRF: state-changing requests must come from our own origin.
 *  3. "View as customer" sessions are read-only: any non-GET request is rejected here, before
 *     it can reach a server action or route handler.
 */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const adminHost = (process.env.ADMIN_HOST ?? "admin.localhost:3000").toLowerCase();
  const onAdminHost = host === adminHost;
  const isAdminPath = pathname === "/admin" || pathname.startsWith("/admin/");

  if (onAdminHost) {
    const allow = (process.env.ADMIN_IP_ALLOWLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (allow.length) {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
      if (!allow.includes(ip)) return new NextResponse("Forbidden", { status: 403 });
    }
    if (pathname === "/") return NextResponse.redirect(new URL("/admin", req.url));
    if (!isAdminPath) return new NextResponse("Not found", { status: 404 });
  } else if (isAdminPath) {
    return new NextResponse("Not found", { status: 404 });
  }

  if (!SAFE_METHODS.has(req.method)) {
    const origin = req.headers.get("origin");
    if (origin) {
      let originHost = "";
      try {
        originHost = new URL(origin).host.toLowerCase();
      } catch {
        // malformed origin: rejected below
      }
      if (originHost !== host) return NextResponse.json({ error: "cross-origin request rejected" }, { status: 403 });
    } else if (req.headers.get("sec-fetch-site") && req.headers.get("sec-fetch-site") !== "same-origin") {
      return NextResponse.json({ error: "cross-origin request rejected" }, { status: 403 });
    }
    if (!onAdminHost && req.cookies.has("mg_viewas") && pathname !== "/api/view-as/exit") {
      return NextResponse.json({ error: "read-only session: viewing as customer" }, { status: 403 });
    }
  }

  const headers = new Headers(req.headers);
  headers.set("x-mg-path", pathname);
  headers.set("x-mg-admin-host", onAdminHost ? "1" : "0");
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
