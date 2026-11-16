import { NextResponse } from "next/server";
import { currentProject, getSession, inWorkspace } from "@/lib/server/auth";
import { EXPORTS, toCsv, toJson } from "@/lib/server/exports";
import { parseRange } from "@/lib/server/queries";
import { rateLimited } from "@/lib/server/rate-limit";

/**
 * Read API + CSV export for every table: GET /api/export/{users|features|models|orgs|alerts|keys|
 * budgets|overrides|plans|revenue|margins}?format=csv|json&range=today|7d|30d|mtd
 * Scoped to the caller's current workspace and project by the session; RLS enforces it in the database.
 */
export async function GET(req: Request, { params }: { params: Promise<{ table: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (await rateLimited("export", 30)) return NextResponse.json({ error: "rate limited" }, { status: 429 });
  const { table } = await params;
  const exporter = Object.hasOwn(EXPORTS, table) ? EXPORTS[table] : undefined;
  if (!exporter) return NextResponse.json({ error: "unknown table" }, { status: 404 });

  const url = new URL(req.url);
  const project = await currentProject();
  const range = parseRange(url.searchParams.get("range") ?? undefined);
  const data = await inWorkspace(session, (tx) => exporter(tx, project.id, range, url.searchParams));

  if (url.searchParams.get("format") === "json") {
    return new NextResponse(toJson(data), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  return new NextResponse(toCsv(data), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="marginly-${table}-${new Date().toISOString().slice(0, 10)}.csv"`,
      "cache-control": "no-store",
    },
  });
}
