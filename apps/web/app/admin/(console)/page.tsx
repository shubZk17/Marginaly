import { formatUsd } from "@marginly/shared";
import { rows, sql } from "@marginly/shared/db/client";
import { deadLetterQueue } from "@marginly/shared/queue";
import { keys } from "@marginly/shared/redis";
import type { Metadata } from "next";
import { SubmitButton } from "@/components/client";
import { BarList, Card, CardHeader, PageHeader, Stat } from "@/components/ui";
import { formatCompact, formatInt, relativeTime } from "@/lib/format";
import { replayDlqAction } from "@/lib/server/actions/admin";
import { adminDb, requireAdmin } from "@/lib/server/admin-auth";
import { redis } from "@/lib/server/db";

export const metadata: Metadata = { title: "Platform" };

interface Platform { db_bytes: number; workspaces: number; suspended: number; events_today: number; errors_today: number }
interface Growth {
  signups: { day: string; n: number }[];
  events: { day: string; n: number }[];
  funnel: { signed_up: number; first_event: number; first_budget: number };
  weekly_active: number;
}

/** p95 of collector /v1/events latency over the last 15 minutes, from the per-minute bucket histograms. */
async function ingestP95(): Promise<{ p95: number | null; count: number }> {
  const minute = Math.floor(Date.now() / 60_000);
  const hists = await Promise.all(Array.from({ length: 15 }, (_, i) => redis().hgetall(keys.metricIngestLatency(minute - i))));
  const merged = new Map<number, number>();
  for (const h of hists) for (const [b, n] of Object.entries(h)) merged.set(Number(b), (merged.get(Number(b)) ?? 0) + Number(n));
  const count = [...merged.values()].reduce((a, b) => a + b, 0);
  if (!count) return { p95: null, count };
  let seen = 0;
  for (const b of [...merged.keys()].sort((x, y) => x - y)) {
    seen += merged.get(b)!;
    if (seen >= count * 0.95) return { p95: b, count };
  }
  return { p95: null, count };
}

const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(0)}%` : "—");

export default async function AdminPlatformPage() {
  const admin = await requireAdmin();
  const [[p], [g], ingest, queueRaw, driftRaw, dlq] = await Promise.all([
    rows<{ j: Platform }>(adminDb(), sql`select admin_platform(${admin.id}) as j`).then((r) => r.map((x) => x.j)),
    rows<{ j: Growth }>(adminDb(), sql`select admin_growth(${admin.id}, 30) as j`).then((r) => r.map((x) => x.j)),
    ingestP95().catch(() => ({ p95: null, count: 0 })),
    redis().get(keys.metricQueue).catch(() => null),
    redis().get(keys.metricDrift).catch(() => null),
    deadLetterQueue(redis()).count().catch(() => null),
  ]);
  const queue = queueRaw ? (JSON.parse(queueRaw) as { at: string; waiting: number; delayed: number; lag_ms: number }) : null;
  const drift = driftRaw ? (JSON.parse(driftRaw) as { at: string; corrected: number; drift_micro: string }) : null;
  const maxEvents = Math.max(1, ...g!.events.map((e) => e.n));
  const maxSignups = Math.max(1, ...g!.signups.map((s) => s.n));

  return (
    <>
      <PageHeader title="Platform health" description="Live service health and growth across every workspace. Aggregates only; no tenant data." />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Ingest p95 (15 min)" value={ingest.p95 === null ? "—" : ingest.p95 >= 9999 ? "> 1 s" : `≤ ${ingest.p95} ms`} hint={`${formatInt(ingest.count)} requests`} />
        <Stat label="Queue lag" tone={queue && queue.lag_ms > 30_000 ? "warn" : undefined}
          value={queue ? `${(queue.lag_ms / 1000).toFixed(1)} s` : "—"}
          hint={queue ? `${formatInt(queue.waiting)} waiting, ${formatInt(queue.delayed)} retrying · ${relativeTime(new Date(queue.at))}` : "worker not reporting"} />
        <Stat label="Dead-letter queue" tone={dlq ? "danger" : undefined} value={dlq === null ? "—" : formatInt(dlq)} hint="batches that failed every retry" />
        <Stat label="Counter drift (last reconcile)" tone={drift && drift.corrected > 0 ? "warn" : undefined}
          value={drift ? formatUsd(BigInt(drift.drift_micro), 4) : "—"}
          hint={drift ? `${formatInt(drift.corrected)} fields corrected · ${relativeTime(new Date(drift.at))}` : "no reconcile yet"} />
        <Stat label="Database size" value={`${(p!.db_bytes / 1024 ** 3).toFixed(2)} GB`} />
        <Stat label="Events today" value={formatCompact(p!.events_today)} hint={`${pct(p!.errors_today, p!.events_today)} errors`} />
        <Stat label="Workspaces" value={formatInt(p!.workspaces)} hint={`${formatInt(p!.suspended)} suspended`} />
        <Stat label="Weekly active workspaces" value={formatInt(g!.weekly_active)} />
      </div>

      {dlq ? (
        <Card className="mt-4">
          <CardHeader title="Replay dead letters" description="Re-queues every failed batch. Safe to repeat: events are deduplicated by event_id." />
          <form action={replayDlqAction} className="px-5 pb-4"><SubmitButton size="sm">Replay {formatInt(dlq)} batches</SubmitButton></form>
        </Card>
      ) : null}

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader title="Activation funnel (30 days)" />
          <BarList emptyLabel="No signups yet." items={g!.funnel.signed_up ? [
            { label: "Signed up", value: formatInt(g!.funnel.signed_up), fraction: 1 },
            { label: "Sent a first event", value: formatInt(g!.funnel.first_event), sub: pct(g!.funnel.first_event, g!.funnel.signed_up), fraction: g!.funnel.first_event / g!.funnel.signed_up },
            { label: "Created a budget", value: formatInt(g!.funnel.first_budget), sub: pct(g!.funnel.first_budget, g!.funnel.signed_up), fraction: g!.funnel.first_budget / g!.funnel.signed_up },
          ] : []} />
        </Card>
        <Card>
          <CardHeader title="Signups per day" />
          <BarList emptyLabel="No signups in 30 days." items={g!.signups.slice(-14).reverse().map((s) => ({ label: s.day, value: formatInt(s.n), fraction: s.n / maxSignups }))} />
        </Card>
        <Card>
          <CardHeader title="Events per day" />
          <BarList emptyLabel="No events in 30 days." items={g!.events.slice(-14).reverse().map((e) => ({ label: e.day, value: formatCompact(e.n), fraction: e.n / maxEvents }))} />
        </Card>
      </div>
    </>
  );
}
