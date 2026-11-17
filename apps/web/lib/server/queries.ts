/**
 * Dashboard read queries. Every function here reads ROLLUPS (or small config tables), never
 * raw usage_events, and must be called inside inWorkspace(...) so RLS scopes it to the tenant.
 */
import { addDays, daysInUtcMonth, DIM_SEP, utcMonthStart } from "@marginly/shared";
import { rows, sql, type Tx } from "@marginly/shared/db/client";

export type RangeKey = "today" | "7d" | "30d" | "mtd";

export interface Range {
  key: RangeKey;
  label: string;
  from: Date;
  to: Date;
}

export const RANGE_OPTIONS: { key: RangeKey; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "7d", label: "Last 7 days" },
  { key: "30d", label: "Last 30 days" },
  { key: "mtd", label: "Month to date" },
];

function utcMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function parseRange(raw: string | string[] | undefined, now: Date = new Date()): Range {
  const key = (RANGE_OPTIONS.find((r) => r.key === raw)?.key ?? "30d") as RangeKey;
  const today = utcMidnight(now);
  const to = addDays(today, 1);
  const from = key === "today" ? today : key === "7d" ? addDays(today, -6) : key === "mtd" ? utcMonthStart(now) : addDays(today, -29);
  return { key, label: RANGE_OPTIONS.find((r) => r.key === key)!.label, from, to };
}

const between = (from: Date, to: Date) => sql`bucket >= ${from.toISOString()}::timestamptz and bucket < ${to.toISOString()}::timestamptz`;

export interface Totals {
  cost: bigint;
  requests: bigint;
  tokens: bigint;
  errors: bigint;
  unpriced: bigint;
}

export async function totals(tx: Tx, projectId: string, from: Date, to: Date, dimension = "total", value = ""): Promise<Totals> {
  const [r] = await rows<Totals>(
    tx,
    sql`select coalesce(sum(cost_micro), 0)::bigint as cost, coalesce(sum(requests), 0)::bigint as requests,
               coalesce(sum(tokens_in + tokens_out), 0)::bigint as tokens, coalesce(sum(errors), 0)::bigint as errors,
               coalesce(sum(unpriced_requests), 0)::bigint as unpriced
          from rollup_daily where project_id = ${projectId} and dimension = ${dimension} and dimension_value = ${value} and ${between(from, to)}`,
  );
  return r!;
}

export interface DayPoint {
  day: string;
  cost: bigint;
  requests: bigint;
}

/** One point per UTC day in [from, to), zero-filled. */
export async function dailySeries(tx: Tx, projectId: string, from: Date, to: Date, dimension = "total", value = ""): Promise<DayPoint[]> {
  return rows<DayPoint>(
    tx,
    sql`select to_char(d, 'YYYY-MM-DD') as day, coalesce(r.cost_micro, 0)::bigint as cost, coalesce(r.requests, 0)::bigint as requests
          from generate_series(${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz - interval '1 day', interval '1 day') d
          left join rollup_daily r on r.project_id = ${projectId} and r.dimension = ${dimension} and r.dimension_value = ${value} and r.bucket = d
         order by d`,
  );
}

export interface TopRow {
  value: string;
  cost: bigint;
  requests: bigint;
  tokens: bigint;
  errors: bigint;
  lastActive: Date;
}

export async function topBy(tx: Tx, projectId: string, dimension: string, from: Date, to: Date, limit: number, search?: string): Promise<TopRow[]> {
  const like = search ? `%${search.replace(/[%_\\]/g, "\\$&")}%` : null;
  return rows<TopRow>(
    tx,
    sql`select dimension_value as value, sum(cost_micro)::bigint as cost, sum(requests)::bigint as requests,
               sum(tokens_in + tokens_out)::bigint as tokens, sum(errors)::bigint as errors, max(bucket) as "lastActive"
          from rollup_daily
         where project_id = ${projectId} and dimension = ${dimension} and dimension_value <> '' and ${between(from, to)}
           and (${like}::text is null or dimension_value ilike ${like})
         group by 1 order by 2 desc, 1 limit ${limit}`,
  );
}

export interface Overview {
  today: bigint;
  yesterday: bigint;
  monthToDate: bigint;
  projectedMonthEnd: bigint;
  range: Totals;
  untagged: bigint;
  activeUsers: bigint;
  series: DayPoint[];
  topUsers: TopRow[];
  topFeatures: TopRow[];
}

export async function overview(tx: Tx, projectId: string, range: Range, now: Date = new Date()): Promise<Overview> {
  const today = utcMidnight(now);
  const monthStart = utcMonthStart(now);
  const [todayT, yesterdayT, mtd, rangeT, untaggedT, series, topUsers, topFeatures, active] = [
    await totals(tx, projectId, today, addDays(today, 1)),
    await totals(tx, projectId, addDays(today, -1), today),
    await totals(tx, projectId, monthStart, addDays(today, 1)),
    await totals(tx, projectId, range.from, range.to),
    await totals(tx, projectId, range.from, range.to, "user", ""),
    await dailySeries(tx, projectId, addDays(today, -29), addDays(today, 1)),
    await topBy(tx, projectId, "user", range.from, range.to, 5),
    await topBy(tx, projectId, "feature", range.from, range.to, 5),
    await rows<{ n: bigint }>(
      tx,
      sql`select count(distinct dimension_value) as n from rollup_daily
           where project_id = ${projectId} and dimension = 'user' and dimension_value <> '' and ${between(range.from, range.to)}`,
    ),
  ];
  // Projection: average of the completed days this month x days in month. On the 1st, today's run-rate so far.
  const completedDays = BigInt(now.getUTCDate() - 1);
  const beforeToday = mtd.cost - todayT.cost;
  const days = BigInt(daysInUtcMonth(now));
  const avgDaily = completedDays > 0n ? beforeToday / completedDays : 0n;
  const remainingAfterToday = days - completedDays - 1n;
  const projected =
    completedDays > 0n
      ? beforeToday + (todayT.cost > avgDaily ? todayT.cost : avgDaily) + avgDaily * remainingAfterToday
      : todayT.cost * days;
  return {
    today: todayT.cost, yesterday: yesterdayT.cost, monthToDate: mtd.cost, projectedMonthEnd: projected, range: rangeT,
    untagged: untaggedT.cost, activeUsers: active[0]?.n ?? 0n, series, topUsers, topFeatures,
  };
}

export interface AlertRow {
  id: string;
  kind: string;
  severity: "info" | "warning" | "critical";
  title: string;
  created_at: Date;
  status: string | null;
}

export async function alertFeed(tx: Tx, projectId: string, limit = 10): Promise<AlertRow[]> {
  return rows<AlertRow>(
    tx,
    sql`select a.id, a.kind, a.severity, a.title, a.created_at, o.status from alerts a left join alert_outbox o on o.alert_id = a.id
         where a.project_id = ${projectId} order by a.created_at desc limit ${limit}`,
  );
}

export interface UserRow extends TopRow {
  plan: string | null;
}

export async function usersList(tx: Tx, projectId: string, from: Date, to: Date, search: string | undefined, limit = 500): Promise<UserRow[]> {
  const like = search ? `%${search.replace(/[%_\\]/g, "\\$&")}%` : null;
  return rows<UserRow>(
    tx,
    sql`select r.dimension_value as value, sum(r.cost_micro)::bigint as cost, sum(r.requests)::bigint as requests,
               sum(r.tokens_in + r.tokens_out)::bigint as tokens, sum(r.errors)::bigint as errors, max(r.bucket) as "lastActive",
               max(p.name) as plan
          from rollup_daily r
          left join entity_plans ep on ep.project_id = r.project_id and ep.kind = 'user' and ep.external_id = r.dimension_value
          left join plans p on p.id = ep.plan_id
         where r.project_id = ${projectId} and r.dimension = 'user' and r.dimension_value <> '' and ${between(from, to)}
           and (${like}::text is null or r.dimension_value ilike ${like})
         group by 1 order by 2 desc, 1 limit ${limit}`,
  );
}

export async function userFeatures(tx: Tx, projectId: string, userId: string, from: Date, to: Date): Promise<TopRow[]> {
  const prefix = `${userId}${DIM_SEP}`;
  const res = await rows<TopRow>(
    tx,
    sql`select dimension_value as value, sum(cost_micro)::bigint as cost, sum(requests)::bigint as requests,
               sum(tokens_in + tokens_out)::bigint as tokens, sum(errors)::bigint as errors, max(bucket) as "lastActive"
          from rollup_daily
         where project_id = ${projectId} and dimension = 'user_feature' and starts_with(dimension_value, ${prefix}) and ${between(from, to)}
         group by 1 order by 2 desc`,
  );
  return res.map((r) => ({ ...r, value: r.value.slice(prefix.length) || "(no feature)" }));
}

// ---------------------------------------------------------------- margins

export interface CustomerMargin {
  kind: "user" | "org";
  id: string;
  cost: bigint;
  requests: bigint;
  planId: string | null;
  plan: string | null;
  /** Null when neither explicit revenue nor a plan exists: the UI shows "add revenue to see margin". */
  revenue: bigint | null;
}

/**
 * Cost and revenue per customer for one calendar month. Revenue = the explicit revenue row
 * for the month if present, otherwise the price of the assigned plan.
 */
export async function customerMargins(tx: Tx, projectId: string, kind: "user" | "org", month: Date, limit = 10_000): Promise<CustomerMargin[]> {
  const m = utcMonthStart(month).toISOString().slice(0, 10);
  return rows<CustomerMargin>(
    tx,
    sql`with cost as (
          select dimension_value as id, sum(cost_micro)::bigint as cost, sum(requests)::bigint as requests
            from rollup_daily
           where project_id = ${projectId} and dimension = ${kind} and dimension_value <> ''
             and bucket >= ${m}::date and bucket < (${m}::date + interval '1 month')
           group by 1
        ), ent as (
          select id from cost
          union select external_id from entity_plans where project_id = ${projectId} and kind = ${kind}
          union select external_id from revenue where project_id = ${projectId} and kind = ${kind} and period = ${m}::date
        )
        select ${kind}::text as kind, e.id, coalesce(c.cost, 0)::bigint as cost, coalesce(c.requests, 0)::bigint as requests,
               pl.id as "planId", pl.name as plan, coalesce(rv.amount_micro, pl.price_micro) as revenue
          from ent e
          left join cost c on c.id = e.id
          left join entity_plans ep on ep.project_id = ${projectId} and ep.kind = ${kind} and ep.external_id = e.id
          left join plans pl on pl.id = ep.plan_id
          left join revenue rv on rv.project_id = ${projectId} and rv.kind = ${kind} and rv.external_id = e.id and rv.period = ${m}::date
         order by coalesce(c.cost, 0) desc, e.id limit ${limit}`,
  );
}

/** Margins are shown per org only when orgs carry plans or revenue; otherwise per user. */
export async function marginKind(tx: Tx, projectId: string, requested: string | null | undefined): Promise<"user" | "org"> {
  if (requested === "user" || requested === "org") return requested;
  const [r] = await rows<{ org: boolean }>(
    tx,
    sql`select exists (select 1 from entity_plans where project_id = ${projectId} and kind = 'org')
            or exists (select 1 from revenue where project_id = ${projectId} and kind = 'org') as org`,
  );
  return r?.org ? "org" : "user";
}

// ---------------------------------------------------------------- budget preview

export interface BudgetPreview {
  count: number;
  unit: string;
  examples: string[];
}

/**
 * "Would have affected N users in the last 30 days", from daily rollups.
 * Day windows: subjects with at least one day at or above the threshold.
 * Month windows: subjects whose trailing-30-day total is at or above the threshold.
 */
export async function previewBudget(
  tx: Tx, projectId: string,
  b: { scope: string; scopeValue: string | null; window: "day" | "month"; thresholdMicro: bigint },
  now: Date = new Date(),
): Promise<BudgetPreview> {
  const from = addDays(utcMidnight(now), -29);
  const to = addDays(utcMidnight(now), 1);
  if (b.scope === "project") {
    if (b.window === "day") {
      const res = await rows<{ day: string }>(
        tx,
        sql`select to_char(bucket, 'Mon DD') as day from rollup_daily where project_id = ${projectId} and dimension = 'total' and ${between(from, to)}
             and cost_micro >= ${b.thresholdMicro} order by bucket desc`,
      );
      return { count: res.length, unit: res.length === 1 ? "day" : "days", examples: res.slice(0, 3).map((r) => r.day) };
    }
    const t = await totals(tx, projectId, from, to);
    return { count: t.cost >= b.thresholdMicro ? 1 : 0, unit: "month (trailing 30 days)", examples: [] };
  }

  let dimension = b.scope;
  let planFilter = sql``;
  if (b.scope === "plan") {
    const [plan] = await rows<{ entity_kind: string }>(tx, sql`select entity_kind from plans where id = ${b.scopeValue}::uuid and project_id = ${projectId}`);
    if (!plan) return { count: 0, unit: "customers", examples: [] };
    dimension = plan.entity_kind;
    planFilter = sql`and dimension_value in (select external_id from entity_plans where project_id = ${projectId} and plan_id = ${b.scopeValue}::uuid)`;
  }
  const specific = b.scope !== "plan" && b.scopeValue ? sql`and dimension_value = ${b.scopeValue}` : sql``;
  const agg = b.window === "day" ? sql`max(cost_micro)` : sql`sum(cost_micro)`;
  const res = await rows<{ value: string }>(
    tx,
    sql`select dimension_value as value from rollup_daily
         where project_id = ${projectId} and dimension = ${dimension} and dimension_value <> '' and ${between(from, to)} ${specific} ${planFilter}
         group by 1 having ${agg} >= ${b.thresholdMicro} order by ${agg} desc limit 1000`,
  );
  const noun = dimension === "user" ? "user" : dimension === "org" ? "org" : "feature";
  return { count: res.length, unit: res.length === 1 ? noun : `${noun}s`, examples: res.slice(0, 3).map((r) => r.value) };
}
