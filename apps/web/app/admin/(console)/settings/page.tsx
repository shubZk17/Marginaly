import { rows, sql } from "@marginly/shared/db/client";
import type { Metadata } from "next";
import { ActionForm } from "@/components/action-forms";
import { SubmitButton } from "@/components/client";
import { Badge, Card, CardHeader, Field, Input, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { createBannerAction, saveFlagAction, toggleBannerAction, toggleFlagAction } from "@/lib/server/actions/admin";
import { adminDb, requireAdmin } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: "Flags & banner" };

export default async function AdminSettingsPage() {
  await requireAdmin();
  const [flags, banners] = await Promise.all([
    rows<{ key: string; enabled: boolean; description: string; updated_at: Date }>(adminDb(), sql`select * from feature_flags order by key`),
    rows<{ id: string; message: string; level: string; active: boolean; created_at: Date }>(adminDb(), sql`select * from announcements order by active desc, created_at desc limit 20`),
  ]);

  return (
    <>
      <PageHeader title="Flags & banner" />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Feature flags" description={<>Global on/off switches. Server code reads them with <code>flagOn("key")</code> from <code>lib/server/flags.ts</code>; unknown keys are off.</>} />
          {flags.length ? (
            <Table caption="Feature flags">
              <thead><tr><Th>Flag</Th><Th>State</Th><Th right><span className="sr-only">Actions</span></Th></tr></thead>
              <tbody>
                {flags.map((f) => (
                  <tr key={f.key}>
                    <Td><p className="font-mono text-[13px]">{f.key}</p><p className="text-[13px] text-muted">{f.description}</p></Td>
                    <Td>{f.enabled ? <Badge tone="money">on</Badge> : <Badge>off</Badge>} <span className="text-[13px] text-muted">{relativeTime(f.updated_at)}</span></Td>
                    <Td right>
                      <form action={toggleFlagAction} className="inline">
                        <input type="hidden" name="key" value={f.key} />
                        <SubmitButton size="sm" variant="secondary">{f.enabled ? "Turn off" : "Turn on"}</SubmitButton>
                      </form>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          ) : <p className="px-5 py-5 text-sm text-muted">No flags yet.</p>}
          <div className="border-t border-border px-5 py-4">
            <ActionForm action={saveFlagAction} submit="Save flag" className="flex flex-wrap items-end gap-3">
              <Field label="Key" htmlFor="key"><Input id="key" name="key" required maxLength={64} className="w-44 font-mono" placeholder="gateway.beta" /></Field>
              <Field label="Description" htmlFor="description"><Input id="description" name="description" maxLength={280} className="w-64" /></Field>
            </ActionForm>
          </div>
        </Card>

        <Card>
          <CardHeader title="Broadcast banner" description="Shown at the top of every customer dashboard while active (newest two)." />
          {banners.length ? (
            <Table caption="Banners">
              <thead><tr><Th>Message</Th><Th>State</Th><Th right><span className="sr-only">Actions</span></Th></tr></thead>
              <tbody>
                {banners.map((b) => (
                  <tr key={b.id}>
                    <Td><p>{b.message}</p><p className="text-[13px] text-muted">{b.level} · {relativeTime(b.created_at)}</p></Td>
                    <Td>{b.active ? <Badge tone={b.level === "warning" ? "warn" : "money"}>live</Badge> : <Badge>hidden</Badge>}</Td>
                    <Td right>
                      <form action={toggleBannerAction} className="inline">
                        <input type="hidden" name="id" value={b.id} />
                        <SubmitButton size="sm" variant="secondary">{b.active ? "Hide" : "Show"}</SubmitButton>
                      </form>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          ) : <p className="px-5 py-5 text-sm text-muted">No banners.</p>}
          <div className="border-t border-border px-5 py-4">
            <ActionForm action={createBannerAction} submit="Publish banner" className="flex flex-wrap items-end gap-3">
              <Field label="Message" htmlFor="message"><Input id="message" name="message" required maxLength={280} className="w-72" placeholder="Scheduled maintenance Sunday 02:00 UTC" /></Field>
              <Field label="Level" htmlFor="level"><Select id="level" name="level" className="w-28"><option value="info">Info</option><option value="warning">Warning</option></Select></Field>
            </ActionForm>
          </div>
        </Card>
      </div>
    </>
  );
}
