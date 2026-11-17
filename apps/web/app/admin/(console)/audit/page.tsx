import { isUuid, rows, sql } from "@marginly/shared/db/client";
import type { Metadata } from "next";
import { Badge, Button, Card, Field, Input, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { adminDb, requireAdmin } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: "Audit log" };

export default async function AdminAuditPage({ searchParams }: { searchParams: Promise<{ actor?: string; ws?: string }> }) {
  await requireAdmin();
  const sp = await searchParams;
  const actor = sp.actor === "admin" || sp.actor === "user" || sp.actor === "system" ? sp.actor : null;
  const ws = sp.ws && isUuid(sp.ws) ? sp.ws : null;
  const list = await rows<{ id: bigint; workspace_id: string | null; actor_type: string; actor_id: string | null; action: string; target: string | null; detail: unknown; created_at: Date }>(
    adminDb(),
    sql`select * from audit_log
         where (${actor}::text is null or actor_type = ${actor}) and (${ws}::uuid is null or workspace_id = ${ws}::uuid)
         order by created_at desc limit 200`,
  );

  return (
    <>
      <PageHeader title="Audit log" description="Append-only. Database triggers reject updates, deletes and truncation." />
      <form className="mb-4 flex flex-wrap items-end gap-2">
        <Field label="Actor" htmlFor="actor">
          <Select id="actor" name="actor" defaultValue={actor ?? ""} className="w-32">
            <option value="">All</option><option value="admin">Admin</option><option value="user">User</option><option value="system">System</option>
          </Select>
        </Field>
        <Field label="Workspace id" htmlFor="ws"><Input id="ws" name="ws" defaultValue={ws ?? ""} className="w-80 font-mono" /></Field>
        <Button type="submit">Filter</Button>
      </form>
      <Card>
        <Table caption="Audit log (latest 200)">
          <thead><tr><Th>When</Th><Th>Actor</Th><Th>Action</Th><Th>Target</Th><Th>Detail</Th></tr></thead>
          <tbody>
            {list.map((e) => (
              <tr key={String(e.id)}>
                <Td className="whitespace-nowrap text-muted">{e.created_at.toISOString().slice(0, 19).replace("T", " ")}</Td>
                <Td><Badge tone={e.actor_type === "admin" ? "warn" : "neutral"}>{e.actor_type}</Badge> <span className="font-mono text-[12px] text-muted">{e.actor_id?.slice(0, 8)}</span></Td>
                <Td className="font-mono text-[13px]">{e.action}</Td>
                <Td className="max-w-48 truncate font-mono text-[12px] text-muted">{e.target}</Td>
                <Td className="max-w-80 truncate font-mono text-[12px] text-muted">{JSON.stringify(e.detail)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </>
  );
}
