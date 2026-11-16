import { rows, sql } from "@marginly/shared/db/client";
import { CircleCheck, CircleDashed, CircleX } from "lucide-react";
import type { Metadata } from "next";
import { ActionForm } from "@/components/action-forms";
import { CodeTabs, SubmitButton } from "@/components/client";
import { ExportLink } from "@/components/export-link";
import { Badge, Card, CardHeader, Field, Input, LinkButton, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { createKeyAction, deleteProviderKeyAction, revokeKeyAction, rotateKeyAction, saveProviderKeyAction } from "@/lib/server/actions/workspace";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { collectorUrl, gatewayUrl } from "@/lib/server/db";
import { PROVIDER_LABEL, snippets, type Mode, type ProviderId } from "@/lib/snippets";

export const metadata: Metadata = { title: "Connections" };

interface KeyRow {
  id: string; name: string; prefix: string; created_at: Date; last_used_at: Date | null; revoked_at: Date | null; disabled_by_admin: boolean;
}

export default async function ConnectionsPage({ searchParams }: { searchParams: Promise<{ provider?: string; mode?: string }> }) {
  const sp = await searchParams;
  const session = await requireSession();
  const project = await currentProject();
  const provider = (["openai", "anthropic", "gemini"].includes(sp.provider ?? "") ? sp.provider : "openai") as ProviderId;
  const mode = (sp.mode === "gateway" ? "gateway" : "sdk") as Mode;

  const { keys, connections } = await inWorkspace(session, async (tx) => ({
    keys: await rows<KeyRow>(tx, sql`select id, name, prefix, created_at, last_used_at, revoked_at, disabled_by_admin from project_keys where project_id = ${project.id} order by created_at desc`),
    connections: await rows<{ provider: ProviderId; key_hint: string; created_at: Date }>(
      tx, sql`select provider, key_hint, created_at from provider_connections where project_id = ${project.id}`,
    ),
  }));
  const active = keys.filter((k) => !k.revoked_at && !k.disabled_by_admin);
  const fresh = project.lastEventAt && Date.now() - project.lastEventAt.getTime() < 15 * 60_000;

  return (
    <>
      <PageHeader title="Connections" description={`How ${project.name} (${project.env}) sends usage to Marginly.`}
        actions={<LinkButton href="/app/onboarding" size="sm">Run setup wizard</LinkButton>} />

      <div className="grid gap-4 sm:grid-cols-3">
        <Card className="p-5">
          <p className="text-[13px] text-muted">Ingestion</p>
          <p className="mt-2 flex items-center gap-2 text-base font-semibold">
            {fresh ? <CircleCheck size={18} className="text-money" aria-hidden="true" /> : project.lastEventAt ? <CircleDashed size={18} className="text-warn" aria-hidden="true" /> : <CircleX size={18} className="text-muted" aria-hidden="true" />}
            {fresh ? "Receiving events" : project.lastEventAt ? "Quiet" : "No events yet"}
          </p>
          <p className="mt-1 text-[13px] text-muted">Last event {relativeTime(project.lastEventAt)}</p>
        </Card>
        <Card className="p-5">
          <p className="text-[13px] text-muted">Active keys</p>
          <p className="num mt-2 text-2xl font-semibold">{active.length}</p>
          <p className="mt-1 text-[13px] text-muted">{keys.length - active.length} revoked or disabled</p>
        </Card>
        <Card className="p-5">
          <p className="text-[13px] text-muted">First event</p>
          <p className="mt-2 text-base font-semibold">{project.firstEventAt ? project.firstEventAt.toISOString().slice(0, 10) : "—"}</p>
          <p className="mt-1 text-[13px] text-muted">Collector: <span className="font-mono">{collectorUrl()}</span></p>
        </Card>
      </div>

      <Card className="mt-4">
        <CardHeader title="Project keys" description="Stored as a SHA-256 hash. The full key is shown once, when created." action={<ExportLink table="keys" />} />
        {keys.length ? (
          <Table caption="Project keys">
            <thead><tr><Th>Name</Th><Th>Key</Th><Th>Health</Th><Th right>Created</Th><Th right>Actions</Th></tr></thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id}>
                  <Td className="font-medium">{k.name}</Td>
                  <Td className="font-mono text-[13px]">{k.prefix}…</Td>
                  <Td>
                    {k.disabled_by_admin ? <Badge tone="danger">Disabled by Marginly</Badge>
                      : k.revoked_at ? <Badge>Revoked {relativeTime(k.revoked_at)}</Badge>
                      : <Badge tone="money">Active</Badge>}
                  </Td>
                  <Td right className="text-muted">{relativeTime(k.created_at)}</Td>
                  <Td right>
                    {!k.revoked_at && !session.readOnly ? (
                      <div className="flex justify-end gap-2">
                        <ActionForm action={rotateKeyAction} submit="Rotate" submitVariant="secondary" className="flex flex-col items-end gap-2">
                          <input type="hidden" name="id" value={k.id} />
                        </ActionForm>
                        <form action={revokeKeyAction}>
                          <input type="hidden" name="id" value={k.id} />
                          <SubmitButton variant="danger" size="sm">Revoke</SubmitButton>
                        </form>
                      </div>
                    ) : null}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : <p className="px-5 py-6 text-sm text-muted">No keys yet. Create one below.</p>}
        <div className="border-t border-border px-5 py-4">
          <ActionForm action={createKeyAction} submit="Create key" disabled={session.readOnly} className="flex flex-wrap items-end gap-3">
            <Field label="New key name" htmlFor="key-name"><Input id="key-name" name="name" placeholder="backend-prod" maxLength={60} className="w-56" /></Field>
          </ActionForm>
        </div>
      </Card>

      <Card className="mt-4">
        <CardHeader title="Provider keys (gateway mode only)"
          description="Needed only if you route calls through the Marginly gateway. Envelope-encrypted with a per-workspace data key; never shown again after saving." />
        <Table caption="Provider keys">
          <thead><tr><Th>Provider</Th><Th>Status</Th><Th right>Saved</Th><Th right>Actions</Th></tr></thead>
          <tbody>
            {(Object.keys(PROVIDER_LABEL) as ProviderId[]).map((p) => {
              const c = connections.find((x) => x.provider === p);
              return (
                <tr key={p}>
                  <Td className="font-medium">{PROVIDER_LABEL[p]}</Td>
                  <Td>{c ? <Badge tone="money">Saved · ends in {c.key_hint}</Badge> : <Badge>Not set</Badge>}</Td>
                  <Td right className="text-muted">{c ? relativeTime(c.created_at) : "—"}</Td>
                  <Td right>
                    {c && !session.readOnly ? (
                      <form action={deleteProviderKeyAction} className="inline">
                        <input type="hidden" name="provider" value={p} />
                        <SubmitButton variant="danger" size="sm">Remove</SubmitButton>
                      </form>
                    ) : null}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
        <div className="border-t border-border px-5 py-4">
          <ActionForm action={saveProviderKeyAction} submit="Save provider key" disabled={session.readOnly} className="flex flex-wrap items-end gap-3">
            <Field label="Provider" htmlFor="pk-provider">
              <Select id="pk-provider" name="provider" defaultValue={provider} className="w-44">
                {(Object.keys(PROVIDER_LABEL) as ProviderId[]).map((p) => <option key={p} value={p}>{PROVIDER_LABEL[p]}</option>)}
              </Select>
            </Field>
            <Field label="API key" htmlFor="pk-key">
              <Input id="pk-key" name="apiKey" type="password" autoComplete="off" spellCheck={false} required className="w-72" placeholder="sk-…" />
            </Field>
          </ActionForm>
        </div>
      </Card>

      <Card className="mt-4">
        <CardHeader title="Snippets" description="Replace mk_live_your_project_key with one of your keys. Tag every request with user_id, org_id and feature." />
        <div className="space-y-4 px-5 py-4">
          <form className="flex flex-wrap items-end gap-3">
            <Field label="Provider" htmlFor="sn-provider">
              <Select id="sn-provider" name="provider" defaultValue={provider} className="w-44">
                {(Object.keys(PROVIDER_LABEL) as ProviderId[]).map((p) => <option key={p} value={p}>{PROVIDER_LABEL[p]}</option>)}
              </Select>
            </Field>
            <Field label="Mode" htmlFor="sn-mode">
              <Select id="sn-mode" name="mode" defaultValue={mode} className="w-36">
                <option value="sdk">SDK</option>
                <option value="gateway">Gateway</option>
              </Select>
            </Field>
            <SubmitButton variant="secondary" size="md">Show</SubmitButton>
          </form>
          <CodeTabs tabs={snippets(provider, mode, { key: "mk_live_your_project_key", collectorUrl: collectorUrl(), gatewayUrl: gatewayUrl() })} />
        </div>
      </Card>
    </>
  );
}
