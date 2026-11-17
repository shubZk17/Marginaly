import { formatUsd } from "@marginly/shared";
import { isUuid, rows, sql } from "@marginly/shared/db/client";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-forms";
import { SubmitButton } from "@/components/client";
import { Badge, Card, CardHeader, Field, Input, PageHeader, Stat, Table, Td, Th } from "@/components/ui";
import { formatInt, relativeTime, shortDate } from "@/lib/format";
import { extendTrialAction, setKeysDisabledAction, setLimitsAction, setStatusAction, viewAsAction } from "@/lib/server/actions/admin";
import { adminDb, requireAdmin } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: "Workspace" };

interface Detail {
  workspace: { id: string; name: string; status: string; plan_tier: string; trial_ends_at: string | null; ingest_quota_month: number; ingest_rate_per_sec: number; retention_days: number; signup_email_domain: string | null; created_at: string };
  members: { email: string; role: string; since: string }[];
  projects: { id: string; name: string; env: string; first_event_at: string | null; last_event_at: string | null }[];
  keys: { prefix: string; name: string; created_at: string; last_used_at: string | null; revoked_at: string | null; disabled_by_admin: boolean }[];
  days: { day: string; requests: number; errors: number; cost_micro: number }[];
  budgets: number;
  budget_alerts_30d: number;
}

const d = (s: string | null) => (s ? new Date(s) : null);

export default async function AdminWorkspacePage({ params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const [row] = await rows<{ j: Detail | null }>(adminDb(), sql`select admin_workspace_detail(${admin.id}, ${id}) as j`);
  const w = row?.j;
  if (!w) notFound();

  const ws = w.workspace;
  const requests = w.days.reduce((a, x) => a + x.requests, 0);
  const errors = w.days.reduce((a, x) => a + x.errors, 0);
  const lastEvent = w.projects.map((p) => d(p.last_event_at)).filter((x): x is Date => !!x).sort((a, b) => b.getTime() - a.getTime())[0];
  const liveKeys = w.keys.filter((k) => !k.revoked_at);
  const keysDisabled = liveKeys.length > 0 && liveKeys.every((k) => k.disabled_by_admin);
  const hidden = <input type="hidden" name="workspaceId" value={ws.id} />;

  return (
    <>
      <PageHeader title={ws.name}
        description={<span>{ws.id} · created {shortDate(ws.created_at)} · {ws.signup_email_domain ?? "no signup domain"}</span>}
        actions={ws.status === "suspended" ? <Badge tone="danger">suspended</Badge> : <Badge tone="money">active</Badge>} />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Events/day (14d avg)" value={formatInt(Math.round(requests / 14))} hint={`${formatInt(requests)} in 14 days`} />
        <Stat label="Last event" value={lastEvent ? relativeTime(lastEvent) : "never"} />
        <Stat label="Error rate (14d)" tone={requests && errors / requests > 0.05 ? "warn" : undefined} value={requests ? `${((errors / requests) * 100).toFixed(1)}%` : "—"} />
        <Stat label="Budgets" value={formatInt(w.budgets)} hint={`${formatInt(w.budget_alerts_30d)} budget alerts in 30 days`} />
        <Stat label="Plan" value={ws.plan_tier} hint={ws.trial_ends_at ? `trial ends ${shortDate(ws.trial_ends_at)}` : "no trial"} />
        <Stat label="Ingest quota" value={formatInt(ws.ingest_quota_month)} hint="events per month" />
        <Stat label="Ingest rate limit" value={`${formatInt(ws.ingest_rate_per_sec)}/s`} hint="per project" />
        <Stat label="Retention" value={`${ws.retention_days} days`} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Actions" description="Every action is written to the audit log with your admin id." />
          <div className="space-y-4 px-5 pb-5">
            <form action={setStatusAction} className="flex flex-wrap items-end gap-2">
              {hidden}
              <input type="hidden" name="status" value={ws.status === "suspended" ? "active" : "suspended"} />
              <Field label="Reason" htmlFor="reason"><Input id="reason" name="reason" maxLength={280} className="w-64" placeholder="Abuse report #123" /></Field>
              <SubmitButton size="sm" variant={ws.status === "suspended" ? "secondary" : "danger"}>{ws.status === "suspended" ? "Unsuspend" : "Suspend workspace"}</SubmitButton>
            </form>
            <form action={setKeysDisabledAction}>
              {hidden}
              <input type="hidden" name="disabled" value={keysDisabled ? "false" : "true"} />
              <SubmitButton size="sm" variant={keysDisabled ? "secondary" : "danger"}>{keysDisabled ? "Re-enable all keys" : "Disable all keys"}</SubmitButton>
            </form>
            <ActionForm action={setLimitsAction} submit="Save limits" submitVariant="secondary" className="flex flex-wrap items-end gap-2">
              {hidden}
              <Field label="Events per month" htmlFor="quota"><Input id="quota" name="quota" type="number" min={0} defaultValue={ws.ingest_quota_month} className="num w-36" /></Field>
              <Field label="Events per second" htmlFor="rate"><Input id="rate" name="rate" type="number" min={1} defaultValue={ws.ingest_rate_per_sec} className="num w-28" /></Field>
            </ActionForm>
            <ActionForm action={extendTrialAction} submit="Extend trial" submitVariant="secondary" className="flex flex-wrap items-end gap-2">
              {hidden}
              <Field label="Days" htmlFor="days"><Input id="days" name="days" type="number" min={1} max={365} defaultValue={14} className="num w-24" /></Field>
            </ActionForm>
            <ActionForm action={viewAsAction} submit="Create view-as link" submitVariant="secondary">
              {hidden}
              <p className="text-sm text-muted">Opens the customer dashboard read-only for 30 minutes. Writes are refused and every page view is audited.</p>
            </ActionForm>
          </div>
        </Card>

        <Card>
          <CardHeader title="Last 14 days" />
          <Table caption="Daily usage">
            <thead><tr><Th>Day</Th><Th right>Requests</Th><Th right>Errors</Th><Th right>LLM cost</Th></tr></thead>
            <tbody>
              {w.days.slice().reverse().map((x) => (
                <tr key={x.day}><Td>{x.day}</Td><Td right>{formatInt(x.requests)}</Td><Td right>{formatInt(x.errors)}</Td><Td right>{formatUsd(BigInt(x.cost_micro))}</Td></tr>
              ))}
            </tbody>
          </Table>
          {w.days.length === 0 ? <p className="px-5 py-5 text-sm text-muted">No events in 14 days.</p> : null}
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader title="Members" />
          <Table caption="Members">
            <thead><tr><Th>Email</Th><Th>Role</Th></tr></thead>
            <tbody>{w.members.map((m) => <tr key={m.email}><Td>{m.email}</Td><Td><Badge>{m.role}</Badge></Td></tr>)}</tbody>
          </Table>
        </Card>
        <Card>
          <CardHeader title="Projects" />
          <Table caption="Projects">
            <thead><tr><Th>Project</Th><Th right>Last event</Th></tr></thead>
            <tbody>{w.projects.map((p) => <tr key={p.id}><Td>{p.name} <Badge>{p.env}</Badge></Td><Td right className="text-muted">{p.last_event_at ? relativeTime(new Date(p.last_event_at)) : "never"}</Td></tr>)}</tbody>
          </Table>
        </Card>
        <Card>
          <CardHeader title="Project keys" />
          <Table caption="Project keys">
            <thead><tr><Th>Key</Th><Th>State</Th><Th right>Last used</Th></tr></thead>
            <tbody>
              {w.keys.map((k) => (
                <tr key={k.prefix + k.created_at}>
                  <Td className="font-mono text-[13px]">{k.prefix}…</Td>
                  <Td>{k.revoked_at ? <Badge>revoked</Badge> : k.disabled_by_admin ? <Badge tone="danger">disabled by admin</Badge> : <Badge tone="money">live</Badge>}</Td>
                  <Td right className="text-muted">{k.last_used_at ? relativeTime(new Date(k.last_used_at)) : "never"}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      </div>
    </>
  );
}
