import { addDays, formatUsd, microToChartNumber } from "@marginly/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { SpendChart } from "@/components/charts";
import { BarList, Card, CardHeader, PageHeader, Stat } from "@/components/ui";
import { formatInt, share, shortDate } from "@/lib/format";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { dailySeries, parseRange, totals, userFeatures } from "@/lib/server/queries";

export const metadata: Metadata = { title: "User" };

export default async function UserDetailPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const userId = decodeURIComponent((await params).id);
  const session = await requireSession();
  const project = await currentProject();
  const range = parseRange((await searchParams).range);
  const today = new Date();
  const from30 = addDays(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())), -29);
  const { t, series, features, projectTotal } = await inWorkspace(session, async (tx) => ({
    t: await totals(tx, project.id, range.from, range.to, "user", userId),
    series: await dailySeries(tx, project.id, from30, addDays(from30, 30), "user", userId),
    features: await userFeatures(tx, project.id, userId, range.from, range.to),
    projectTotal: await totals(tx, project.id, range.from, range.to),
  }));
  const maxFeature = features[0]?.cost ?? 1n;

  return (
    <>
      <p className="mb-3 text-[13px] text-muted"><Link href={`/app/users?range=${range.key}`} className="hover:text-fg">← All users</Link></p>
      <PageHeader title={userId} description={`End user · ${range.label.toLowerCase()}`} />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Cost" value={formatUsd(t.cost)} tone="money" hint={`${share(t.cost, projectTotal.cost)} of project spend`} />
        <Stat label="Requests" value={formatInt(t.requests)} hint={t.requests > 0n ? `${formatUsd(t.cost / t.requests)} per request` : undefined} />
        <Stat label="Tokens" value={formatInt(t.tokens)} />
        <Stat label="Errors" value={formatInt(t.errors)} tone={t.errors > 0n ? "warn" : undefined} hint={share(t.errors, t.requests) + " of requests"} />
      </div>

      <Card className="mt-4">
        <CardHeader title="Daily cost" description="Last 30 days, UTC" />
        <div className="px-3 py-4">
          <SpendChart
            data={series.map((p) => ({ day: p.day, label: shortDate(p.day), cost: microToChartNumber(p.cost) }))}
            summary={`Daily cost for ${userId} over the last 30 days, total ${formatUsd(series.reduce((a, p) => a + p.cost, 0n))}.`}
          />
        </div>
      </Card>

      <Card className="mt-4">
        <CardHeader title="Cost by feature" description={range.label} />
        <BarList emptyLabel="No activity in this range."
          items={features.map((f) => ({ label: f.value, value: formatUsd(f.cost), sub: `${formatInt(f.requests)} req`, fraction: Number((f.cost * 1000n) / (maxFeature || 1n)) / 1000 }))} />
      </Card>
    </>
  );
}
