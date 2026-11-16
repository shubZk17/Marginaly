import { formatUsd } from "@marginly/shared";
import type { Metadata } from "next";
import { ExportLink } from "@/components/export-link";
import { Card, CardHeader, EmptyState, LinkButton, PageHeader, Table, Td, Th } from "@/components/ui";
import { formatCompact, formatInt, share } from "@/lib/format";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { parseRange, topBy, totals } from "@/lib/server/queries";

export const metadata: Metadata = { title: "Features" };

export default async function FeaturesPage({ searchParams }: { searchParams: Promise<{ range?: string }> }) {
  const session = await requireSession();
  const project = await currentProject();
  const range = parseRange((await searchParams).range);
  const { features, models, total, untagged } = await inWorkspace(session, async (tx) => ({
    features: await topBy(tx, project.id, "feature", range.from, range.to, 200),
    models: await topBy(tx, project.id, "model", range.from, range.to, 50),
    total: await totals(tx, project.id, range.from, range.to),
    untagged: await totals(tx, project.id, range.from, range.to, "feature", ""),
  }));

  return (
    <>
      <PageHeader title="Features" description={`Where the money goes inside your product, ${range.label.toLowerCase()}.`}
        actions={<ExportLink table="features" params={{ range: range.key }} />} />

      {features.length === 0 ? (
        <EmptyState
          title="No tagged features in this range"
          body="Pass a feature name with each request (for example chat, summarize, agent-research) to see which parts of your product drive cost."
          action={<LinkButton href="/app/connections" variant="primary">See tagging snippets</LinkButton>}
          sample={
            <Table caption="Sample features">
              <thead><tr><Th>Feature</Th><Th right>Cost</Th><Th right>Share</Th><Th right>Cost / request</Th></tr></thead>
              <tbody>
                <tr><Td>agent-research</Td><Td right>$1,204.11</Td><Td right>58.2%</Td><Td right>$0.0841</Td></tr>
                <tr><Td>chat</Td><Td right>$611.90</Td><Td right>29.6%</Td><Td right>$0.0062</Td></tr>
              </tbody>
            </Table>
          }
        />
      ) : (
        <Card>
          <CardHeader title="Cost by feature" description={untagged.cost > 0n ? `${formatUsd(untagged.cost)} (${share(untagged.cost, total.cost)}) has no feature tag` : "All spend in this range is tagged"} />
          <Table caption="Features by cost">
            <thead><tr><Th>Feature</Th><Th right>Cost</Th><Th right>Share</Th><Th right>Requests</Th><Th right>Cost / request</Th><Th right>Tokens</Th><Th right>Errors</Th></tr></thead>
            <tbody>
              {features.map((f) => (
                <tr key={f.value} className="hover:bg-surface-2/50">
                  <Td className="font-medium">{f.value}</Td>
                  <Td right className="font-medium">{formatUsd(f.cost)}</Td>
                  <Td right className="text-muted">{share(f.cost, total.cost)}</Td>
                  <Td right>{formatInt(f.requests)}</Td>
                  <Td right>{f.requests > 0n ? formatUsd(f.cost / f.requests, 4) : "—"}</Td>
                  <Td right>{formatCompact(f.tokens)}</Td>
                  <Td right className={f.errors > 0n ? "text-warn" : "text-muted"}>{formatInt(f.errors)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {models.length ? (
        <Card className="mt-4">
          <CardHeader title="Cost by model" description={range.label} action={<ExportLink table="models" params={{ range: range.key }} />} />
          <Table caption="Models by cost">
            <thead><tr><Th>Provider / model</Th><Th right>Cost</Th><Th right>Share</Th><Th right>Requests</Th><Th right>Tokens</Th></tr></thead>
            <tbody>
              {models.map((m) => (
                <tr key={m.value}>
                  <Td className="font-mono text-[13px]">{m.value}</Td>
                  <Td right className="font-medium">{formatUsd(m.cost)}</Td>
                  <Td right className="text-muted">{share(m.cost, total.cost)}</Td>
                  <Td right>{formatInt(m.requests)}</Td>
                  <Td right>{formatCompact(m.tokens)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      ) : null}
    </>
  );
}
