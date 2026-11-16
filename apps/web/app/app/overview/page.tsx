import { formatUsd, microToChartNumber } from "@marginly/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { SpendChart } from "@/components/charts";
import { AlertFeed, UnpricedBanner, UntaggedBanner } from "@/components/shared-blocks";
import { BarList, Card, CardHeader, EmptyState, LinkButton, PageHeader, Stat } from "@/components/ui";
import { formatInt, share, shortDate } from "@/lib/format";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { alertFeed, overview, parseRange } from "@/lib/server/queries";

export const metadata: Metadata = { title: "Overview" };

const SAMPLE = [
  { label: "ada@example.com", value: "$412.80", fraction: 1, sub: "41%" },
  { label: "linus@example.com", value: "$188.20", fraction: 0.46, sub: "19%" },
  { label: "grace@example.com", value: "$96.05", fraction: 0.23, sub: "10%" },
];

export default async function OverviewPage({ searchParams }: { searchParams: Promise<{ range?: string }> }) {
  const session = await requireSession();
  const project = await currentProject();
  const range = parseRange((await searchParams).range);
  const { data, alerts } = await inWorkspace(session, async (tx) => ({
    data: await overview(tx, project.id, range),
    alerts: await alertFeed(tx, project.id, 8),
  }));

  if (!project.firstEventAt && data.range.requests === 0n && data.monthToDate === 0n) {
    return (
      <>
        <PageHeader title="Overview" description={`${project.name} · ${project.env}`} />
        <EmptyState
          title="No events yet"
          body="Connect your app and this page fills in within seconds of your first LLM call."
          action={<LinkButton href="/app/onboarding" variant="primary">Connect your app</LinkButton>}
          sample={<BarList items={SAMPLE} emptyLabel="" />}
        />
      </>
    );
  }

  const delta = data.today - data.yesterday;
  const series = data.series.map((p) => ({ day: p.day, label: shortDate(p.day), cost: microToChartNumber(p.cost) }));
  const maxUser = data.topUsers[0]?.cost ?? 1n;
  const maxFeature = data.topFeatures[0]?.cost ?? 1n;
  const thirtyDayTotal = data.series.reduce((a, p) => a + p.cost, 0n);

  return (
    <>
      <PageHeader title="Overview" description={`${project.name} · ${project.env} · ${range.label.toLowerCase()} (UTC)`} />
      <UnpricedBanner unpriced={data.range.unpriced} />
      <UntaggedBanner untagged={data.untagged} total={data.range.cost} />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Spend today" value={formatUsd(data.today)} tone="money"
          hint={delta === 0n ? "Same as yesterday" : `${delta > 0n ? "▲" : "▼"} ${formatUsd(delta > 0n ? delta : -delta)} vs yesterday`} />
        <Stat label="Month to date" value={formatUsd(data.monthToDate)} />
        <Stat label="Projected month-end" value={formatUsd(data.projectedMonthEnd)} hint="At this month's average daily rate" />
        <Stat label={`Active users · ${range.label.toLowerCase()}`} value={formatInt(data.activeUsers)}
          hint={data.activeUsers > 0n ? `${formatUsd(data.range.cost / data.activeUsers)} per active user` : "Tag requests with user_id"} />
      </div>

      <Card className="mt-4">
        <CardHeader title="Daily spend" description="Last 30 days, UTC" />
        <div className="px-3 py-4">
          <SpendChart data={series} summary={`Daily spend for the last 30 days. Total ${formatUsd(thirtyDayTotal)}; today ${formatUsd(data.today)}.`} />
        </div>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Top 5 users" description={range.label} action={<Link href="/app/users" className="text-[13px] text-muted hover:text-fg">All users →</Link>} />
          <BarList emptyLabel="No tagged users in this range."
            items={data.topUsers.map((u) => ({
              label: <Link href={`/app/users/${encodeURIComponent(u.value)}`} className="hover:underline">{u.value}</Link>,
              value: formatUsd(u.cost), sub: share(u.cost, data.range.cost), fraction: Number((u.cost * 1000n) / maxUser) / 1000,
            }))} />
        </Card>
        <Card>
          <CardHeader title="Top 5 features" description={range.label} action={<Link href="/app/features" className="text-[13px] text-muted hover:text-fg">All features →</Link>} />
          <BarList emptyLabel="No tagged features in this range."
            items={data.topFeatures.map((f) => ({
              label: f.value, value: formatUsd(f.cost), sub: share(f.cost, data.range.cost), fraction: Number((f.cost * 1000n) / maxFeature) / 1000,
            }))} />
        </Card>
      </div>

      <Card className="mt-4">
        <CardHeader title="Alerts" description="Budget thresholds, hard caps, runaway loops and unpriced models" />
        <AlertFeed alerts={alerts} />
      </Card>
    </>
  );
}
