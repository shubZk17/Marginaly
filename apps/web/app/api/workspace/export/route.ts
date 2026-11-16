import { rows, sql } from "@marginly/shared/db/client";
import { NextResponse } from "next/server";
import { getSession, inWorkspace } from "@/lib/server/auth";
import { toJson, type ExportRow } from "@/lib/server/exports";
import { rateLimited } from "@/lib/server/rate-limit";

// Secrets are deliberately excluded: key hashes, encrypted provider keys and webhook signing secrets.
const TABLES: Record<string, string> = {
  workspace: "select id, name, status, plan_tier, ingest_quota_month, retention_days, created_at from workspaces",
  projects: "select id, name, env, settings, first_event_at, last_event_at, created_at from projects",
  project_keys: "select id, project_id, name, prefix, created_at, revoked_at from project_keys",
  provider_connections: "select project_id, provider, key_hint, created_at from provider_connections",
  entities: "select project_id, kind, external_id, first_seen, last_seen from entities",
  plans: "select id, project_id, name, entity_kind, price_micro from plans",
  entity_plans: "select project_id, kind, external_id, plan_id from entity_plans",
  revenue: "select project_id, kind, external_id, amount_micro, period, source from revenue",
  budgets: 'select id, project_id, name, scope, scope_value, "window", threshold_micro, action, fail_mode, enabled, created_at from budgets',
  budget_overrides: "select project_id, dimension, value, kind, raise_micro, expires_at, reason, created_by, created_at from budget_overrides",
  alert_channels: "select kind, target, enabled, created_at from alert_channels",
  alerts: "select project_id, kind, severity, title, body, created_at from alerts order by created_at desc limit 100000",
  rollup_daily: "select project_id, dimension, dimension_value, bucket, cost_micro, tokens_in, tokens_out, tokens_cached, requests, errors, unpriced_requests from rollup_daily order by bucket",
  audit_log: "select actor_type, actor_id, action, target, detail, created_at from audit_log order by created_at desc limit 100000",
};

/**
 * Workspace data export (GET /api/workspace/export). Raw events are summarised by the daily
 * rollups included here; they are retained only for the workspace's retention window.
 */
export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (session.role !== "owner" && session.role !== "admin" && !session.viewAs) return NextResponse.json({ error: "owners and admins only" }, { status: 403 });
  if (await rateLimited("ws-export", 5, 300)) return NextResponse.json({ error: "rate limited" }, { status: 429 });

  const dump = await inWorkspace(session, async (tx) => {
    const out: Record<string, ExportRow[]> = {};
    // Every statement runs under RLS for this workspace; the literal SQL above contains no user input.
    for (const [name, query] of Object.entries(TABLES)) out[name] = await rows<ExportRow>(tx, sql.raw(query));
    return out;
  });
  const body = `{"exported_at":"${new Date().toISOString()}","workspace_id":"${session.workspaceId}","data":{${Object.entries(dump)
    .map(([k, v]) => `"${k}":${toJson(v)}`)
    .join(",")}}}`;
  return new NextResponse(body, {
    headers: {
      "content-type": "application/json",
      "content-disposition": `attachment; filename="marginly-workspace-${session.workspaceId}.json"`,
      "cache-control": "no-store",
    },
  });
}
