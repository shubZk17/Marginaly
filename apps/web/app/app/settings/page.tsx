import { rows, sql } from "@marginly/shared/db/client";
import type { Metadata } from "next";
import { ActionForm } from "@/components/action-forms";
import { SubmitButton } from "@/components/client";
import { Badge, buttonClass, Card, CardHeader, Field, Input, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { formatInt, relativeTime } from "@/lib/format";
import { addChannelAction, createProjectAction, deleteChannelAction, deleteWorkspaceAction, renameWorkspaceAction } from "@/lib/server/actions/workspace";
import { inWorkspace, listProjects, requireSession } from "@/lib/server/auth";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const session = await requireSession();
  const projects = await listProjects();
  const { ws, members, channels } = await inWorkspace(session, async (tx) => ({
    ws: (await rows<{ plan_tier: string; ingest_quota_month: bigint; retention_days: number; trial_ends_at: Date | null; created_at: Date }>(
      tx, sql`select plan_tier, ingest_quota_month, retention_days, trial_ends_at, created_at from workspaces where id = ${session.workspaceId}`,
    ))[0]!,
    members: await rows<{ email: string; name: string; role: string; created_at: Date }>(
      tx,
      // users is a global identity table; the join is restricted to this workspace's members by RLS on workspace_members.
      sql`select u.email, u.name, m.role, m.created_at from workspace_members m join users u on u.id = m.user_id
           where m.workspace_id = ${session.workspaceId} order by m.created_at`,
    ),
    channels: await rows<{ id: string; kind: string; target: string; enabled: boolean; created_at: Date }>(
      tx, sql`select id, kind, target, enabled, created_at from alert_channels order by created_at`,
    ),
  }));
  const ro = session.readOnly;

  return (
    <>
      <PageHeader title="Settings" description="Workspace, projects, alert channels and your data." />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Workspace" />
          <div className="space-y-4 px-5 py-4">
            <ActionForm action={renameWorkspaceAction} submit="Save" disabled={ro}>
              <Field label="Name" htmlFor="ws-name"><Input id="ws-name" name="name" defaultValue={session.workspaceName} maxLength={120} required /></Field>
            </ActionForm>
            <dl className="grid grid-cols-2 gap-3 border-t border-border pt-4 text-sm">
              <div><dt className="text-muted">Plan</dt><dd className="mt-0.5 font-medium capitalize">{ws.plan_tier} (free at launch)</dd></div>
              <div><dt className="text-muted">Event quota</dt><dd className="num mt-0.5 font-medium">{formatInt(ws.ingest_quota_month)} / month</dd></div>
              <div><dt className="text-muted">Raw event retention</dt><dd className="num mt-0.5 font-medium">{ws.retention_days} days</dd></div>
              <div><dt className="text-muted">Created</dt><dd className="mt-0.5 font-medium">{ws.created_at.toISOString().slice(0, 10)}</dd></div>
            </dl>
          </div>
        </Card>

        <Card>
          <CardHeader title="Projects" description="One project per app and environment. Each has its own keys, budgets and data." />
          <ul className="divide-y divide-border/60">
            {projects.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm">
                <span className="font-medium">{p.name}</span>
                <span className="flex items-center gap-3 text-muted"><Badge tone={p.env === "prod" ? "money" : "neutral"}>{p.env}</Badge> last event {relativeTime(p.lastEventAt)}</span>
              </li>
            ))}
          </ul>
          <div className="border-t border-border px-5 py-4">
            <ActionForm action={createProjectAction} submit="Create project" disabled={ro} className="flex flex-wrap items-end gap-3">
              <Field label="Name" htmlFor="p-name"><Input id="p-name" name="name" required maxLength={80} placeholder="Web app" className="w-48" /></Field>
              <Field label="Environment" htmlFor="p-env">
                <Select id="p-env" name="env" defaultValue="prod" className="w-32"><option value="prod">prod</option><option value="staging">staging</option></Select>
              </Field>
            </ActionForm>
          </div>
        </Card>
      </div>

      <Card className="mt-4">
        <CardHeader title="Alert channels" description="Where budget, hard-cap and runaway-loop alerts are delivered. Webhooks are signed with HMAC-SHA256 (header X-Marginly-Signature)." />
        {channels.length ? (
          <Table caption="Alert channels">
            <thead><tr><Th>Type</Th><Th>Destination</Th><Th right>Added</Th><Th right>Actions</Th></tr></thead>
            <tbody>
              {channels.map((c) => (
                <tr key={c.id}>
                  <Td><Badge tone="info">{c.kind}</Badge></Td>
                  <Td className="max-w-[360px] truncate font-mono text-[13px]">{c.kind === "email" ? c.target : c.target.replace(/(https?:\/\/[^/]+\/).*/, "$1…")}</Td>
                  <Td right className="text-muted">{relativeTime(c.created_at)}</Td>
                  <Td right>
                    {ro ? null : (
                      <form action={deleteChannelAction} className="inline">
                        <input type="hidden" name="id" value={c.id} />
                        <SubmitButton variant="danger" size="sm">Remove</SubmitButton>
                      </form>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : <p className="px-5 py-6 text-sm text-muted">No channels. Alerts still appear in the Overview feed.</p>}
        <div className="border-t border-border px-5 py-4">
          <ActionForm action={addChannelAction} submit="Add channel" disabled={ro} className="flex flex-wrap items-end gap-3">
            <Field label="Type" htmlFor="c-kind">
              <Select id="c-kind" name="kind" defaultValue="email" className="w-36">
                <option value="email">Email</option><option value="slack">Slack webhook</option><option value="webhook">Signed webhook</option>
              </Select>
            </Field>
            <Field label="Email address or URL" htmlFor="c-target"><Input id="c-target" name="target" required className="w-80" placeholder="alerts@yourco.com or https://…" /></Field>
          </ActionForm>
        </div>
      </Card>

      <Card className="mt-4">
        <CardHeader title="Members" description="People with access to this workspace." />
        <Table caption="Workspace members">
          <thead><tr><Th>Name</Th><Th>Email</Th><Th>Role</Th><Th right>Joined</Th></tr></thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.email}><Td className="font-medium">{m.name || "—"}</Td><Td>{m.email}</Td><Td><Badge>{m.role}</Badge></Td><Td right className="text-muted">{relativeTime(m.created_at)}</Td></tr>
            ))}
          </tbody>
        </Table>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Export your data" description="Everything Marginly holds for this workspace: configuration, rollups and audit log, as one JSON file." />
          <div className="px-5 py-4">
            <a href="/api/workspace/export" className={buttonClass("secondary", "sm")} download>Download workspace export</a>
          </div>
        </Card>
        <Card className="border-danger/40">
          <CardHeader title="Delete workspace" description="Permanently deletes all projects, keys, budgets, rollups and raw events. This cannot be undone." />
          <div className="px-5 py-4">
            <ActionForm action={deleteWorkspaceAction} submit="Delete this workspace" submitVariant="danger" disabled={ro || session.role !== "owner"}>
              <Field label={`Type “${session.workspaceName}” to confirm`} htmlFor="confirm"><Input id="confirm" name="confirm" autoComplete="off" required /></Field>
            </ActionForm>
          </div>
        </Card>
      </div>
    </>
  );
}
