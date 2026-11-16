import { rows, sql } from "@marginly/shared/db/client";
import { NextResponse } from "next/server";
import { currentProject, getSession, inWorkspace } from "@/lib/server/auth";

/** Polled by the onboarding wizard: has this project received an event since `since`? */
export async function GET(req: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const project = await currentProject();
  const sinceRaw = new URL(req.url).searchParams.get("since");
  const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw) : new Date(0);
  const [p] = await inWorkspace(session, (tx) =>
    rows<{ first_event_at: Date | null; last_event_at: Date | null; n: bigint }>(
      tx,
      sql`select p.first_event_at, p.last_event_at,
                 (select coalesce(sum(requests), 0) from rollup_daily r where r.project_id = p.id and r.dimension = 'total')::bigint as n
            from projects p where p.id = ${project.id}`,
    ),
  );
  const at = p?.first_event_at ?? null;
  const received = Boolean(at && (at >= since || (p?.last_event_at && p.last_event_at >= since)));
  return NextResponse.json(
    { received, firstEventAt: at?.toISOString() ?? null, events: Number(p?.n ?? 0n) },
    { headers: { "cache-control": "no-store" } },
  );
}
