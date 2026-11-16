import { microToUsdString, utcMonthStart } from "@marginly/shared";
import { rows, sql, type Tx } from "@marginly/shared/db/client";
import { customerMargins, hasOrgData, topBy, usersList, type Range } from "./queries";

type Cell = string | number | bigint | boolean | Date | null | undefined;
export type ExportRow = Record<string, Cell>;

const usd = (micro: bigint | null | undefined) => (micro === null || micro === undefined ? "" : microToUsdString(micro, 6));

/**
 * Every table in the product has an export here; /api/export/[table] serves each as CSV or JSON.
 * Money is exported as exact decimal USD (6 places), never as a float.
 */
export const EXPORTS: Record<string, (tx: Tx, projectId: string, range: Range, params: URLSearchParams) => Promise<ExportRow[]>> = {
  async users(tx, projectId, range, params) {
    const list = await usersList(tx, projectId, range.from, range.to, params.get("q") ?? undefined, 50_000);
    return list.map((u) => ({
      user_id: u.value, cost_usd: usd(u.cost), requests: u.requests, tokens: u.tokens, errors: u.errors, plan: u.plan,
      last_active: u.lastActive,
    }));
  },
  async features(tx, projectId, range) {
    const list = await topBy(tx, projectId, "feature", range.from, range.to, 50_000);
    return list.map((f) => ({ feature: f.value, cost_usd: usd(f.cost), requests: f.requests, tokens: f.tokens, errors: f.errors, last_active: f.lastActive }));
  },
  async models(tx, projectId, range) {
    const list = await topBy(tx, projectId, "model", range.from, range.to, 50_000);
    return list.map((m) => ({ model: m.value, cost_usd: usd(m.cost), requests: m.requests, tokens: m.tokens, errors: m.errors }));
  },
  async orgs(tx, projectId, range) {
    const list = await topBy(tx, projectId, "org", range.from, range.to, 50_000);
    return list.map((o) => ({ org_id: o.value, cost_usd: usd(o.cost), requests: o.requests, tokens: o.tokens, errors: o.errors, last_active: o.lastActive }));
  },
  async alerts(tx, projectId) {
    return rows<ExportRow>(
      tx,
      sql`select a.created_at, a.kind, a.severity, a.title, o.status as delivery_status from alerts a
            left join alert_outbox o on o.alert_id = a.id where a.project_id = ${projectId} order by a.created_at desc limit 50000`,
    );
  },
  async keys(tx, projectId) {
    return rows<ExportRow>(
      tx,
      sql`select name, prefix, created_at, last_used_at, revoked_at, disabled_by_admin from project_keys where project_id = ${projectId} order by created_at`,
    );
  },
  async budgets(tx, projectId) {
    const list = await rows<{ name: string; scope: string; scope_value: string | null; window: string; threshold_micro: bigint; action: string; fail_mode: string; enabled: boolean; created_at: Date }>(
      tx,
      sql`select name, scope, scope_value, "window", threshold_micro, action, fail_mode, enabled, created_at from budgets where project_id = ${projectId} order by created_at`,
    );
    return list.map((b) => ({ ...b, threshold_micro: undefined, threshold_usd: usd(b.threshold_micro) }));
  },
  async overrides(tx, projectId) {
    const list = await rows<{ dimension: string; value: string; kind: string; raise_micro: bigint | null; expires_at: Date | null; reason: string | null; created_by: string; created_at: Date }>(
      tx,
      sql`select dimension, value, kind, raise_micro, expires_at, reason, created_by, created_at from budget_overrides where project_id = ${projectId} order by created_at desc`,
    );
    return list.map((o) => ({ ...o, raise_micro: undefined, raise_usd: usd(o.raise_micro) }));
  },
  async plans(tx, projectId) {
    const list = await rows<{ name: string; entity_kind: string; price_micro: bigint; customers: bigint }>(
      tx,
      sql`select p.name, p.entity_kind, p.price_micro, (select count(*) from entity_plans ep where ep.plan_id = p.id) as customers
            from plans p where p.project_id = ${projectId} order by p.name`,
    );
    return list.map((p) => ({ plan: p.name, billed_per: p.entity_kind, price_usd: usd(p.price_micro), customers: p.customers }));
  },
  async revenue(tx, projectId) {
    const list = await rows<{ period: string; kind: string; external_id: string; amount_micro: bigint; source: string }>(
      tx,
      sql`select period, kind, external_id, amount_micro, source from revenue where project_id = ${projectId} order by period desc, external_id limit 50000`,
    );
    return list.map((r) => ({ period: r.period, kind: r.kind, id: r.external_id, amount_usd: usd(r.amount_micro), source: r.source }));
  },
  async margins(tx, projectId, _range, params) {
    const by = params.get("by") === "org" || (params.get("by") !== "user" && (await hasOrgData(tx, projectId))) ? "org" : "user";
    const monthRaw = params.get("month");
    const month = monthRaw && /^\d{4}-\d{2}$/.test(monthRaw) ? new Date(`${monthRaw}-01T00:00:00Z`) : utcMonthStart(new Date());
    const list = await customerMargins(tx, projectId, by, month, 50_000);
    return list.map((c) => ({
      month: month.toISOString().slice(0, 7), kind: c.kind, id: c.id, plan: c.plan, cost_usd: usd(c.cost), revenue_usd: usd(c.revenue),
      margin_usd: c.revenue === null ? "" : usd(c.revenue - c.cost),
      margin_pct: c.revenue === null || c.revenue <= 0n ? "" : (Number(((c.revenue - c.cost) * 10_000n) / c.revenue) / 100).toFixed(2),
      requests: c.requests,
    }));
  },
};

function csvCell(v: Cell): string {
  if (v === null || v === undefined) return "";
  let s = v instanceof Date ? v.toISOString() : String(v);
  // Neutralise spreadsheet formula injection: user-controlled ids can start with = + - @.
  if (/^[=+\-@\t\r]/.test(s) && typeof v === "string") s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(data: ExportRow[]): string {
  if (!data.length) return "";
  const columns = Object.keys(data[0]!).filter((c) => data[0]![c] !== undefined);
  return [columns.join(","), ...data.map((r) => columns.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
}

export function toJson(data: ExportRow[]): string {
  return JSON.stringify(data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}
