import { formatUsd } from "@marginly/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { ExportLink } from "@/components/export-link";
import { UntaggedBanner } from "@/components/shared-blocks";
import { Badge, Button, Card, EmptyState, Input, LinkButton, PageHeader, Table, Td, Th } from "@/components/ui";
import { formatCompact, formatInt, lastActiveDay, share } from "@/lib/format";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { parseRange, totals, usersList } from "@/lib/server/queries";

export const metadata: Metadata = { title: "Users" };

export default async function UsersPage({ searchParams }: { searchParams: Promise<{ range?: string; q?: string }> }) {
  const sp = await searchParams;
  const session = await requireSession();
  const project = await currentProject();
  const range = parseRange(sp.range);
  const q = sp.q?.trim().slice(0, 100) || undefined;
  const { list, total, untagged } = await inWorkspace(session, async (tx) => ({
    list: await usersList(tx, project.id, range.from, range.to, q),
    total: await totals(tx, project.id, range.from, range.to),
    untagged: await totals(tx, project.id, range.from, range.to, "user", ""),
  }));

  return (
    <>
      <PageHeader title="Users" description={`Cost per end user, ${range.label.toLowerCase()}. Sorted by spend.`}
        actions={<ExportLink table="users" params={{ range: range.key, q }} />} />
      <UntaggedBanner untagged={untagged.cost} total={total.cost} />

      <form className="mb-4 flex max-w-md gap-2" role="search">
        <input type="hidden" name="range" value={range.key} />
        <label htmlFor="q" className="sr-only">Search users</label>
        <Input id="q" name="q" type="search" placeholder="Search by user id" defaultValue={q} />
        <Button type="submit">Search</Button>
      </form>

      {list.length === 0 ? (
        <EmptyState
          title={q ? `No users match “${q}”` : "No tagged users in this range"}
          body={q ? "Try a different search or a longer date range." : "Pass user_id with each request and every customer appears here with their exact cost."}
          action={q ? <LinkButton href={`/app/users?range=${range.key}`}>Clear search</LinkButton> : <LinkButton href="/app/connections" variant="primary">See tagging snippets</LinkButton>}
          sample={
            <Table caption="Sample users">
              <thead><tr><Th>User</Th><Th right>Cost</Th><Th right>Share</Th><Th right>Requests</Th></tr></thead>
              <tbody>
                <tr><Td>ada@example.com</Td><Td right>$412.80</Td><Td right>41.0%</Td><Td right>18,204</Td></tr>
                <tr><Td>linus@example.com</Td><Td right>$188.20</Td><Td right>18.7%</Td><Td right>9,120</Td></tr>
              </tbody>
            </Table>
          }
        />
      ) : (
        <Card>
          <Table caption={`Users by cost, ${range.label.toLowerCase()}`}>
            <thead>
              <tr><Th>User</Th><Th>Plan</Th><Th right>Cost</Th><Th right>Share</Th><Th right>Requests</Th><Th right>Tokens</Th><Th right>Errors</Th><Th right>Last active</Th></tr>
            </thead>
            <tbody>
              {list.map((u) => (
                <tr key={u.value} className="hover:bg-surface-2/50">
                  <Td><Link href={`/app/users/${encodeURIComponent(u.value)}?range=${range.key}`} className="font-medium hover:underline">{u.value}</Link></Td>
                  <Td>{u.plan ? <Badge>{u.plan}</Badge> : <span className="text-muted">—</span>}</Td>
                  <Td right className="font-medium">{formatUsd(u.cost)}</Td>
                  <Td right className="text-muted">{share(u.cost, total.cost)}</Td>
                  <Td right>{formatInt(u.requests)}</Td>
                  <Td right>{formatCompact(u.tokens)}</Td>
                  <Td right className={u.errors > 0n ? "text-warn" : "text-muted"}>{formatInt(u.errors)}</Td>
                  <Td right className="text-muted">{lastActiveDay(u.lastActive)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {list.length >= 500 ? <p className="px-5 py-3 text-xs text-muted">Showing the top 500 by cost. Export CSV for the full list.</p> : null}
        </Card>
      )}
    </>
  );
}
