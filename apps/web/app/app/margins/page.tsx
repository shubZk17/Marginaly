import { formatUsd, marginBps, microToChartNumber, PROVIDERS, utcMonthStart } from "@marginly/shared";
import { rows, sql } from "@marginly/shared/db/client";
import { providerUsageSync } from "@marginly/shared/integrations";
import { TrendingDown } from "lucide-react";
import type { Metadata } from "next";
import { ActionForm } from "@/components/action-forms";
import { MarginScatter } from "@/components/charts";
import { SubmitButton } from "@/components/client";
import { ExportLink } from "@/components/export-link";
import { Badge, Banner, Button, Card, CardHeader, EmptyState, Field, Input, PageHeader, Select, Stat, Table, Td, Th } from "@/components/ui";
import { bpsToPct, formatInt } from "@/lib/format";
import { addRevenueAction, assignPlanAction, createPlanAction, deletePlanAction, deleteRevenueAction, importRevenueCsvAction } from "@/lib/server/actions/margins";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { customerMargins, marginKind, topBy, type CustomerMargin } from "@/lib/server/queries";

export const metadata: Metadata = { title: "Margins" };

const LABEL = { openai: "OpenAI", anthropic: "Anthropic", gemini: "Gemini" } as const;

function MarginCell({ revenue, cost }: { revenue: bigint | null; cost: bigint }) {
  if (revenue === null) return <span className="text-muted">add revenue to see margin</span>;
  const m = revenue - cost;
  return (
    <span className={m < 0n ? "text-danger" : undefined}>
      {formatUsd(m)} <span className="text-muted">({bpsToPct(marginBps(revenue, cost))})</span>
    </span>
  );
}

export default async function MarginsPage({ searchParams }: { searchParams: Promise<{ month?: string; by?: string }> }) {
  const sp = await searchParams;
  const session = await requireSession();
  const project = await currentProject();
  const month = sp.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month) ? new Date(`${sp.month}-01T00:00:00Z`) : utcMonthStart(new Date());
  const monthKey = month.toISOString().slice(0, 7);
  const monthEnd = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
  const monthLabel = month.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  const data = await inWorkspace(session, async (tx) => {
    const by = await marginKind(tx, project.id, sp.by);
    return {
      by,
      customers: await customerMargins(tx, project.id, by, month),
      features: await topBy(tx, project.id, "feature", month, monthEnd, 20),
      models: await topBy(tx, project.id, "model", month, monthEnd, 500),
      plans: await rows<{ id: string; name: string; entity_kind: string; price_micro: bigint; customers: bigint }>(
        tx,
        sql`select p.id, p.name, p.entity_kind, p.price_micro, (select count(*) from entity_plans ep where ep.plan_id = p.id) as customers
              from plans p where p.project_id = ${project.id} order by p.price_micro, p.name`,
      ),
      revenue: await rows<{ id: string; kind: string; external_id: string; amount_micro: bigint; source: string }>(
        tx,
        sql`select id, kind, external_id, amount_micro, source from revenue
             where project_id = ${project.id} and period = ${`${monthKey}-01`}::date order by amount_micro desc, external_id limit 50`,
      ),
    };
  });
  const { by, customers, features, models, plans, revenue } = data;
  const reconciled = await Promise.all(PROVIDERS.map((p) => providerUsageSync[p].monthTotalMicro(monthKey)));
  const ro = session.readOnly;

  const withRevenue = customers.filter((c): c is CustomerMargin & { revenue: bigint } => c.revenue !== null);
  const missing = customers.length - withRevenue.length;
  const totalCost = customers.reduce((a, c) => a + c.cost, 0n);
  const knownRevenue = withRevenue.reduce((a, c) => a + c.revenue, 0n);
  const knownCost = withRevenue.reduce((a, c) => a + c.cost, 0n);
  const active = customers.filter((c) => c.requests > 0n).length;
  const lossMakers = withRevenue.filter((c) => c.cost > c.revenue).sort((a, b) => (b.cost - b.revenue > a.cost - a.revenue ? 1 : -1));
  const point = (c: CustomerMargin & { revenue: bigint }) => ({ id: c.id, cost: microToChartNumber(c.cost), revenue: microToChartNumber(c.revenue) });

  const planAgg = new Map<string, { customers: number; revenue: bigint; cost: bigint }>();
  for (const c of withRevenue) {
    if (!c.planId) continue;
    const a = planAgg.get(c.planId) ?? { customers: 0, revenue: 0n, cost: 0n };
    a.customers++;
    a.revenue += c.revenue;
    a.cost += c.cost;
    planAgg.set(c.planId, a);
  }
  const providerCost = (p: string) => models.filter((m) => m.value.startsWith(`${p}/`)).reduce((a, m) => a + m.cost, 0n);
  const noun = by === "org" ? "org" : "user";

  return (
    <>
      <PageHeader title="Margins" description={`LLM cost against revenue per ${noun}, ${monthLabel}.`}
        actions={<ExportLink table="margins" params={{ month: monthKey, by }} />} />

      <form className="mb-4 flex flex-wrap items-end gap-2">
        <Field label="Month" htmlFor="m-month"><Input id="m-month" name="month" type="month" defaultValue={monthKey} className="w-40" /></Field>
        <Field label="Customers are" htmlFor="m-by">
          <Select id="m-by" name="by" defaultValue={by} className="w-32"><option value="user">Users</option><option value="org">Orgs</option></Select>
        </Field>
        <Button type="submit">Show</Button>
      </form>

      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Revenue" value={withRevenue.length ? formatUsd(knownRevenue) : "—"} hint={`${formatInt(withRevenue.length)} ${noun}s with revenue`} />
        <Stat label="LLM cost" value={formatUsd(totalCost)} hint={`${formatInt(active)} active ${noun}s`} />
        <Stat label="Gross margin" tone={knownRevenue - knownCost < 0n ? "danger" : "money"}
          value={withRevenue.length ? bpsToPct(marginBps(knownRevenue, knownCost)) : "—"}
          hint={withRevenue.length ? `${formatUsd(knownRevenue - knownCost)} on customers with revenue` : "add revenue to see margin"} />
        <Stat label={`Cost per active ${noun}`} value={active ? formatUsd(totalCost / BigInt(active)) : "—"} />
      </div>

      {missing > 0 ? (
        <Banner tone="info">
          {formatInt(missing)} {noun}{missing === 1 ? " has" : "s have"} cost but no plan or revenue this month, so no margin is shown for them. Assign a plan or add revenue below.
        </Banner>
      ) : null}

      {customers.length === 0 ? (
        <EmptyState title={`No ${noun} cost or revenue in ${monthLabel}`}
          body="Tag requests with user_id (or org_id), create plans with their monthly price, and assign customers to them. Margins appear as soon as both sides exist." />
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader title="Cost vs revenue" description="Each point is a customer. Above the line, they cost more than they pay." />
              <div className="px-3 pb-4">
                {withRevenue.length ? (
                  <MarginScatter profitable={withRevenue.filter((c) => c.cost <= c.revenue).map(point)} lossMaking={lossMakers.map(point)}
                    summary={`${lossMakers.length} of ${withRevenue.length} customers with revenue are loss-making in ${monthLabel}.`} />
                ) : <p className="px-2 py-8 text-sm text-muted">Add revenue to see the scatter.</p>}
              </div>
            </Card>
            <Card>
              <CardHeader title={<span className="flex items-center gap-2"><TrendingDown size={15} className="text-danger" aria-hidden="true" /> Loss-makers</span>}
                description="Customers whose LLM cost exceeds what they pay this month." />
              {lossMakers.length ? (
                <Table caption="Loss-making customers">
                  <thead><tr><Th>Customer</Th><Th>Plan</Th><Th right>Revenue</Th><Th right>Cost</Th><Th right>Loss</Th></tr></thead>
                  <tbody>
                    {lossMakers.slice(0, 15).map((c) => (
                      <tr key={c.id}>
                        <Td className="font-medium">{c.id}</Td>
                        <Td className="text-muted">{c.plan ?? "—"}</Td>
                        <Td right>{formatUsd(c.revenue)}</Td>
                        <Td right>{formatUsd(c.cost)}</Td>
                        <Td right className="text-danger">{formatUsd(c.cost - c.revenue)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              ) : <p className="px-5 py-5 text-sm text-muted">{withRevenue.length ? "No loss-makers this month." : "Add revenue to find loss-makers."}</p>}
            </Card>
          </div>

          <Card className="mt-4">
            <CardHeader title={`Margin per ${noun}`} description="Revenue is the explicit amount for the month when entered, otherwise the plan price." />
            <Table caption={`Margin per ${noun}`}>
              <thead><tr><Th>Customer</Th><Th>Plan</Th><Th right>Requests</Th><Th right>Revenue</Th><Th right>Cost</Th><Th right>Margin</Th></tr></thead>
              <tbody>
                {customers.slice(0, 200).map((c) => (
                  <tr key={c.id}>
                    <Td className="font-medium">{c.id}</Td>
                    <Td className="text-muted">{c.plan ?? "—"}</Td>
                    <Td right>{formatInt(c.requests)}</Td>
                    <Td right>{c.revenue === null ? "—" : formatUsd(c.revenue)}</Td>
                    <Td right>{formatUsd(c.cost)}</Td>
                    <Td right><MarginCell revenue={c.revenue} cost={c.cost} /></Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            {customers.length > 200 ? <p className="border-t border-border px-5 py-3 text-sm text-muted">Showing the 200 most expensive of {formatInt(customers.length)}. Export for the full list.</p> : null}
          </Card>
        </>
      )}

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Margin per plan" action={<ExportLink table="plans" />} description={`Customers billed per ${noun} on each plan, ${monthLabel}.`} />
          {plans.length ? (
            <Table caption="Plans">
              <thead><tr><Th>Plan</Th><Th right>Price</Th><Th right>Customers</Th><Th right>Cost</Th><Th right>Margin</Th><Th right><span className="sr-only">Actions</span></Th></tr></thead>
              <tbody>
                {plans.map((p) => {
                  const a = planAgg.get(p.id);
                  return (
                    <tr key={p.id}>
                      <Td className="font-medium">{p.name} <Badge>{p.entity_kind}</Badge></Td>
                      <Td right>{formatUsd(p.price_micro)}/mo</Td>
                      <Td right>{formatInt(p.customers)}</Td>
                      <Td right>{a ? formatUsd(a.cost) : "—"}</Td>
                      <Td right>{a ? <MarginCell revenue={a.revenue} cost={a.cost} /> : "—"}</Td>
                      <Td right>
                        {ro ? null : (
                          <form action={deletePlanAction} className="inline">
                            <input type="hidden" name="id" value={p.id} />
                            <SubmitButton variant="danger" size="sm">Delete</SubmitButton>
                          </form>
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          ) : <p className="px-5 py-5 text-sm text-muted">No plans yet. Add your pricing tiers to see margin per plan.</p>}
          <div className="border-t border-border px-5 py-4">
            <ActionForm action={createPlanAction} submit="Add plan" disabled={ro} className="flex flex-wrap items-end gap-3">
              <Field label="Name" htmlFor="p-name"><Input id="p-name" name="name" required maxLength={80} className="w-36" placeholder="Pro" /></Field>
              <Field label="Price per month ($)" htmlFor="p-price"><Input id="p-price" name="priceUsd" required inputMode="decimal" className="num w-28" placeholder="49" /></Field>
              <Field label="Billed per" htmlFor="p-kind">
                <Select id="p-kind" name="entityKind" defaultValue="user" className="w-24"><option value="user">User</option><option value="org">Org</option></Select>
              </Field>
            </ActionForm>
          </div>
          <div className="border-t border-border px-5 py-4">
            <ActionForm action={assignPlanAction} submit="Assign" disabled={ro || !plans.length} className="space-y-3">
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Customers are" htmlFor="a-kind">
                  <Select id="a-kind" name="kind" defaultValue={by} className="w-24"><option value="user">Users</option><option value="org">Orgs</option></Select>
                </Field>
                <Field label="Plan" htmlFor="a-plan">
                  <Select id="a-plan" name="planId" className="w-40">
                    {plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    <option value="">No plan (remove)</option>
                  </Select>
                </Field>
              </div>
              <Field label="Ids" htmlFor="a-ids" hint="Comma or newline separated, up to 1,000">
                <textarea id="a-ids" name="ids" required rows={2} className="w-full rounded-md border border-border bg-bg px-3 py-2 text-sm" placeholder="user_123, user_456" />
              </Field>
            </ActionForm>
          </div>
        </Card>

        <Card>
          <CardHeader title={`Revenue, ${monthLabel}`} action={<ExportLink table="revenue" />}
            description="Explicit revenue overrides the plan price for that customer and month. Stripe sync is not available in v0.1." />
          {revenue.length ? (
            <Table caption="Revenue entries">
              <thead><tr><Th>Customer</Th><Th>Source</Th><Th right>Amount</Th><Th right><span className="sr-only">Actions</span></Th></tr></thead>
              <tbody>
                {revenue.map((r) => (
                  <tr key={r.id}>
                    <Td className="font-medium">{r.kind} {r.external_id}</Td>
                    <Td><Badge>{r.source}</Badge></Td>
                    <Td right>{formatUsd(r.amount_micro)}</Td>
                    <Td right>
                      {ro ? null : (
                        <form action={deleteRevenueAction} className="inline">
                          <input type="hidden" name="id" value={r.id} />
                          <SubmitButton variant="danger" size="sm">Remove</SubmitButton>
                        </form>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          ) : <p className="px-5 py-5 text-sm text-muted">No explicit revenue this month. Plan prices are used where assigned.</p>}
          <div className="border-t border-border px-5 py-4">
            <ActionForm action={addRevenueAction} submit="Save revenue" disabled={ro} className="flex flex-wrap items-end gap-3">
              <Field label="Kind" htmlFor="r-kind">
                <Select id="r-kind" name="kind" defaultValue={by} className="w-24"><option value="user">User</option><option value="org">Org</option></Select>
              </Field>
              <Field label="Id" htmlFor="r-id"><Input id="r-id" name="id" required maxLength={256} className="w-40" placeholder="user_123" /></Field>
              <Field label="Month" htmlFor="r-month"><Input id="r-month" name="month" type="month" required defaultValue={monthKey} className="w-40" /></Field>
              <Field label="Amount ($)" htmlFor="r-amount"><Input id="r-amount" name="amountUsd" required inputMode="decimal" className="num w-28" placeholder="49.00" /></Field>
            </ActionForm>
          </div>
          <div className="border-t border-border px-5 py-4">
            <ActionForm action={importRevenueCsvAction} submit="Upload CSV" disabled={ro} className="flex flex-wrap items-end gap-3">
              <Field label="CSV file" htmlFor="r-file" hint="Header: external_id,month,amount_usd[,kind]. Month as 2026-11.">
                <Input id="r-file" name="file" type="file" accept=".csv,text/csv" required className="w-72 py-1.5" />
              </Field>
            </ActionForm>
          </div>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Cost per feature" action={<ExportLink table="features" />}
            description={withRevenue.length ? "Each feature's cost as a share of this month's known revenue." : "Add revenue to see each feature's share of it."} />
          {features.length ? (
            <Table caption="Cost per feature">
              <thead><tr><Th>Feature</Th><Th right>Requests</Th><Th right>Cost</Th><Th right>% of revenue</Th></tr></thead>
              <tbody>
                {features.map((f) => (
                  <tr key={f.value || "untagged"}>
                    <Td className="font-medium">{f.value || <span className="text-muted">(untagged)</span>}</Td>
                    <Td right>{formatInt(f.requests)}</Td>
                    <Td right>{formatUsd(f.cost)}</Td>
                    <Td right>{knownRevenue > 0n ? `${(Number((f.cost * 10_000n) / knownRevenue) / 100).toFixed(1)}%` : "—"}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          ) : <p className="px-5 py-5 text-sm text-muted">No feature-tagged cost this month.</p>}
        </Card>

        <Card>
          <CardHeader title="Provider reconciliation" description="Marginly's tracked total against each provider's invoice. Provider usage sync is not available in v0.1." />
          <Table caption="Provider reconciliation">
            <thead><tr><Th>Provider</Th><Th right>Marginly total</Th><Th right>Provider invoice</Th><Th right>Difference</Th></tr></thead>
            <tbody>
              {PROVIDERS.map((p, i) => {
                const ours = providerCost(p);
                const theirs = reconciled[i];
                return (
                  <tr key={p}>
                    <Td className="font-medium">{LABEL[p]}</Td>
                    <Td right>{formatUsd(ours)}</Td>
                    <Td right>{theirs === null || theirs === undefined ? <span className="text-muted">not connected</span> : formatUsd(theirs)}</Td>
                    <Td right>{theirs === null || theirs === undefined ? "—" : formatUsd(ours - theirs)}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </Card>
      </div>
    </>
  );
}
