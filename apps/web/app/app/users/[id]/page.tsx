import { addDays, formatUsd, microToChartNumber } from "@marginly/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { SpendChart } from "@/components/charts";
import { Badge, BarList, Card, CardHeader, PageHeader, Stat } from "@/components/ui";
import { formatInt, share, shortDate } from "@/lib/format";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { budgetsForUser, listBudgets, listOverrides } from "@/lib/server/budget-status";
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
  const { t, series, features, projectTotal, userBudgets, userOverrides } = await inWorkspace(session, async (tx) => {
    const overrides = await listOverrides(tx, project.id);
    return {
    userBudgets: await budgetsForUser(tx, project.id, userId, await listBudgets(tx, project.id), overrides),
    userOverrides: overrides.filter((o) => o.dimension === "user" && o.value === userId),
    t: await totals(tx, project.id, range.from, range.to, "user", userId),
    series: await dailySeries(tx, project.id, from30, addDays(from30, 30), "user", userId),
    features: await userFeatures(tx, project.id, userId, range.from, range.to),
    projectTotal: await totals(tx, project.id, range.from, range.to),
    };
  });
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
        <CardHeader title="Budgets for this user" description="Live spend against every budget that applies to them."
          action={<Link href="/app/budgets" className="text-[13px] text-muted hover:text-fg">Manage budgets →</Link>} />
        {userOverrides.length ? (
          <p className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3 text-sm">
            Overrides:
            {userOverrides.map((o) => (
              <Badge key={o.id} tone={o.kind === "block" ? "danger" : o.kind === "raise" ? "warn" : "money"}>
                {o.kind}{o.raiseMicro !== null ? ` to ${formatUsd(o.raiseMicro)}` : ""}{o.expiresAt ? ` until ${o.expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}
              </Badge>
            ))}
          </p>
        ) : null}
        {userBudgets.length ? (
          <ul className="divide-y divide-border/60">
            {userBudgets.map((b) => {
              const pct = b.limit > 0n ? Number((b.spent * 1000n) / b.limit) / 10 : 0;
              const state = b.exempt ? "Allowlisted" : pct >= 100 ? (b.action === "hard" ? "Blocked" : "Over limit") : pct >= 80 ? "Near limit" : "OK";
              return (
                <li key={b.budget.id} className="px-5 py-3.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                    <span className="font-medium">{b.budget.name}</span>
                    <span className="num">
                      {formatUsd(b.spent)} of {formatUsd(b.limit)} per {b.budget.window} · <span className={pct >= 100 && !b.exempt ? "font-medium text-danger" : pct >= 80 && !b.exempt ? "font-medium text-warn" : "text-muted"}>{pct.toFixed(1)}% · {state}</span>
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(pct))} aria-label={`${b.budget.name}: ${pct.toFixed(1)}% used`}>
                    <div className={`h-full rounded-full ${pct >= 100 && !b.exempt ? "bg-danger" : pct >= 80 && !b.exempt ? "bg-warn" : "bg-money"}`} style={{ width: `${Math.min(100, Math.max(1, pct))}%` }} />
                  </div>
                </li>
              );
            })}
          </ul>
        ) : <p className="px-5 py-5 text-sm text-muted">No budget applies to this user yet.</p>}
      </Card>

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
