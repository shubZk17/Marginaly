import { formatUsd } from "@marginly/shared";
import { rows, sql } from "@marginly/shared/db/client";
import type { WorkerContext } from "../context";
import { sendEmail } from "./dispatch";

function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const week = Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function pctChange(now: bigint, before: bigint): string {
  if (before === 0n) return now === 0n ? "no change" : "new spend";
  const bps = ((now - before) * 1000n) / before;
  return `${bps >= 0n ? "+" : ""}${(Number(bps) / 10).toFixed(1)}% vs the week before`;
}

export interface Digest {
  workspaceId: string;
  to: string[];
  subject: string;
  text: string;
}

/** Build (but do not send) the weekly digest for every active workspace that had spend. */
export async function buildDigests(ctx: WorkerContext): Promise<Digest[]> {
  const workspaces = await rows<{ id: string; name: string; emails: string[] }>(
    ctx.system.db,
    sql`select w.id, w.name, array_agg(u.email order by u.email) as emails
          from workspaces w join workspace_members m on m.workspace_id = w.id and m.role in ('owner', 'admin')
          join users u on u.id = m.user_id where w.status = 'active' group by w.id, w.name`,
  );
  const out: Digest[] = [];
  for (const ws of workspaces) {
    const data = await ctx.app.withWorkspace(ws.id, async (tx) => {
      const [totals] = await rows<{ this_week: bigint; last_week: bigint; requests: bigint; unpriced: bigint }>(
        tx,
        sql`select coalesce(sum(cost_micro) filter (where bucket >= now() - interval '7 days'), 0)::bigint as this_week,
                   coalesce(sum(cost_micro) filter (where bucket < now() - interval '7 days'), 0)::bigint as last_week,
                   coalesce(sum(requests) filter (where bucket >= now() - interval '7 days'), 0)::bigint as requests,
                   coalesce(sum(unpriced_requests) filter (where bucket >= now() - interval '7 days'), 0)::bigint as unpriced
              from rollup_daily where dimension = 'total' and bucket >= now() - interval '14 days'`,
      );
      const top = (dimension: string) =>
        rows<{ value: string; cost: bigint }>(
          tx,
          sql`select dimension_value as value, sum(cost_micro)::bigint as cost from rollup_daily
               where dimension = ${dimension} and dimension_value <> '' and bucket >= now() - interval '7 days'
               group by 1 order by 2 desc limit 5`,
        );
      const [alerts] = await rows<{ n: bigint }>(tx, sql`select count(*) as n from alerts where created_at >= now() - interval '7 days'`);
      return { totals: totals!, users: await top("user"), features: await top("feature"), alerts: alerts?.n ?? 0n };
    });
    if (data.totals.this_week === 0n && data.totals.last_week === 0n) continue;
    const list = (items: { value: string; cost: bigint }[]) =>
      items.length ? items.map((i, n) => `  ${n + 1}. ${i.value}  ${formatUsd(i.cost)}`).join("\n") : "  (none tagged)";
    out.push({
      workspaceId: ws.id,
      to: ws.emails,
      subject: `Marginly weekly: ${formatUsd(data.totals.this_week)} LLM spend for ${ws.name}`,
      text: [
        `${ws.name}: last 7 days`,
        ``,
        `Spend: ${formatUsd(data.totals.this_week)} (${pctChange(data.totals.this_week, data.totals.last_week)})`,
        `Requests: ${data.totals.requests.toLocaleString("en-US")}`,
        `Alerts raised: ${data.alerts}`,
        data.totals.unpriced > 0n ? `Unpriced requests (not counted in spend): ${data.totals.unpriced}` : null,
        ``,
        `Top users by cost:`,
        list(data.users),
        ``,
        `Top features by cost:`,
        list(data.features),
        ``,
        `${process.env.APP_URL ?? "http://localhost:3000"}/app/overview`,
      ].filter((l) => l !== null).join("\n"),
    });
  }
  return out;
}

/** Send each workspace's digest at most once per ISO week (guarded by a Redis key). */
export async function sendWeeklyDigests(ctx: WorkerContext, now: Date = new Date()): Promise<{ sent: number }> {
  let sent = 0;
  for (const digest of await buildDigests(ctx)) {
    const claimed = await ctx.redis.set(`digest:${digest.workspaceId}:${isoWeek(now)}`, "1", "EX", 86_400 * 8, "NX");
    if (!claimed) continue;
    for (const to of digest.to) await sendEmail(ctx, to, digest.subject, digest.text);
    sent++;
  }
  return { sent };
}
