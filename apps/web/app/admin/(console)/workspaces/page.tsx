import { rows, sql } from "@marginly/shared/db/client";
import type { Metadata } from "next";
import Link from "next/link";
import { Badge, Button, Card, Input, PageHeader, Table, Td, Th } from "@/components/ui";
import { formatInt, relativeTime, shortDate } from "@/lib/format";
import { adminDb, requireAdmin } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: "Workspaces" };

export default async function AdminWorkspacesPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const admin = await requireAdmin();
  const q = (await searchParams).q?.trim().slice(0, 200) ?? "";
  const list = await rows<{
    id: string; name: string; status: string; plan_tier: string; created_at: Date; trial_ends_at: Date | null;
    owner_email: string | null; events_7d: bigint; last_event_at: Date | null;
  }>(adminDb(), sql`select * from admin_workspaces(${admin.id}, ${q}, 100)`);

  return (
    <>
      <PageHeader title="Workspaces" description="Search by workspace name, workspace id or member email." />
      <form className="mb-4 flex max-w-lg gap-2" role="search">
        <label htmlFor="q" className="sr-only">Search workspaces</label>
        <Input id="q" name="q" type="search" defaultValue={q} placeholder="acme, 3f2a…, founder@acme.ai" />
        <Button type="submit">Search</Button>
      </form>
      <Card>
        <Table caption="Workspaces">
          <thead><tr><Th>Workspace</Th><Th>Owner</Th><Th>Status</Th><Th right>Events (7d)</Th><Th right>Last event</Th><Th right>Created</Th></tr></thead>
          <tbody>
            {list.map((w) => (
              <tr key={w.id}>
                <Td><Link href={`/admin/workspaces/${w.id}`} className="font-medium underline-offset-4 hover:underline">{w.name}</Link></Td>
                <Td className="text-muted">{w.owner_email ?? "—"}</Td>
                <Td>
                  {w.status === "suspended" ? <Badge tone="danger">suspended</Badge> : <Badge tone="money">active</Badge>}{" "}
                  <Badge>{w.plan_tier}{w.trial_ends_at && w.trial_ends_at > new Date() ? " · trial" : ""}</Badge>
                </Td>
                <Td right>{formatInt(w.events_7d)}</Td>
                <Td right className="text-muted">{w.last_event_at ? relativeTime(w.last_event_at) : "never"}</Td>
                <Td right className="text-muted">{shortDate(w.created_at)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
        {list.length === 0 ? <p className="px-5 py-5 text-sm text-muted">No workspaces match.</p> : null}
      </Card>
    </>
  );
}
