import { rows, sql } from "@marginly/shared/db/client";
import type { Metadata } from "next";
import Link from "next/link";
import { Badge, Card, CardHeader, PageHeader, Table, Td, Th } from "@/components/ui";
import { formatInt, relativeTime } from "@/lib/format";
import { adminDb, requireAdmin } from "@/lib/server/admin-auth";
import { isDisposableEmail } from "@/lib/server/auth";

export const metadata: Metadata = { title: "Abuse signals" };

interface Abuse {
  spikes: { id: string; name: string; today: number; avg_day: number }[];
  domains: { domain: string; n: number; last_signup: string }[];
}

// Many signups from one of these is normal, so they are not flagged as a cluster.
const WEBMAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com"]);

export default async function AdminAbusePage() {
  const admin = await requireAdmin();
  const [row] = await rows<{ j: Abuse }>(adminDb(), sql`select admin_abuse(${admin.id}) as j`);
  const { spikes, domains } = row!.j;
  const disposable = domains.filter((d) => isDisposableEmail(`x@${d.domain}`));
  const clusters = domains.filter((d) => d.n >= 3 && !WEBMAIL.has(d.domain) && !isDisposableEmail(`x@${d.domain}`));

  return (
    <>
      <PageHeader title="Abuse signals" description="Heuristics to review by hand. Nothing here acts automatically." />
      <Card>
        <CardHeader title="Ingest spikes" description="Workspaces whose events today exceed 5x their trailing 7-day daily average (and at least 1,000 events)." />
        {spikes.length ? (
          <Table caption="Ingest spikes">
            <thead><tr><Th>Workspace</Th><Th right>Today</Th><Th right>7-day avg/day</Th><Th right>Ratio</Th></tr></thead>
            <tbody>
              {spikes.map((s) => (
                <tr key={s.id}>
                  <Td><Link href={`/admin/workspaces/${s.id}`} className="font-medium hover:underline">{s.name}</Link></Td>
                  <Td right>{formatInt(s.today)}</Td>
                  <Td right>{formatInt(s.avg_day)}</Td>
                  <Td right>{s.avg_day ? `${(s.today / s.avg_day).toFixed(1)}x` : <Badge tone="warn">new</Badge>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : <p className="px-5 py-5 text-sm text-muted">No spikes today.</p>}
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Disposable-email signups (30 days)" />
          {disposable.length ? (
            <Table caption="Disposable-email signups">
              <thead><tr><Th>Domain</Th><Th right>Workspaces</Th><Th right>Last signup</Th></tr></thead>
              <tbody>{disposable.map((d) => <tr key={d.domain}><Td>{d.domain}</Td><Td right>{formatInt(d.n)}</Td><Td right className="text-muted">{relativeTime(new Date(d.last_signup))}</Td></tr>)}</tbody>
            </Table>
          ) : <p className="px-5 py-5 text-sm text-muted">None.</p>}
        </Card>
        <Card>
          <CardHeader title="Signup clusters (30 days)" description="Three or more workspaces from one company domain: often one team, sometimes free-tier farming." />
          {clusters.length ? (
            <Table caption="Signup clusters">
              <thead><tr><Th>Domain</Th><Th right>Workspaces</Th><Th right>Last signup</Th></tr></thead>
              <tbody>
                {clusters.map((d) => (
                  <tr key={d.domain}>
                    <Td><Link href={`/admin/workspaces?q=${encodeURIComponent(`@${d.domain}`)}`} className="hover:underline">{d.domain}</Link></Td>
                    <Td right>{formatInt(d.n)}</Td>
                    <Td right className="text-muted">{relativeTime(new Date(d.last_signup))}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          ) : <p className="px-5 py-5 text-sm text-muted">None.</p>}
        </Card>
      </div>
    </>
  );
}
