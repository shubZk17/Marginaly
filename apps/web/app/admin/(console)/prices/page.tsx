import { formatUsd, PROVIDERS } from "@marginly/shared";
import { rows, sql } from "@marginly/shared/db/client";
import type { Metadata } from "next";
import { ActionForm } from "@/components/action-forms";
import { SubmitButton } from "@/components/client";
import { Badge, Card, CardHeader, Field, Input, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { addPriceAction, togglePriceVerifiedAction } from "@/lib/server/actions/admin";
import { adminDb, requireAdmin } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: "Price table" };

export default async function AdminPricesPage() {
  await requireAdmin();
  const list = await rows<{
    id: string; provider: string; model: string; input_micro_per_mtok: bigint; output_micro_per_mtok: bigint; cached_micro_per_mtok: bigint;
    effective_from: Date; verified: boolean; note: string | null; current: boolean;
  }>(adminDb(), sql`
    select p.*, p.effective_from = max(p.effective_from) filter (where p.effective_from <= now()) over (partition by p.provider, p.model) as current
      from price_table p order by p.provider, p.model, p.effective_from desc`);
  const unverified = list.filter((p) => p.current && !p.verified).length;

  return (
    <>
      <PageHeader title="Price table" description="USD per 1M tokens. A new row with a later effective time changes pricing from that moment on; history is never rewritten." />
      <Card>
        <CardHeader title="Add a price" description="Unpriced events are re-priced automatically once a matching row exists." />
        <div className="px-5 pb-5">
          <ActionForm action={addPriceAction} submit="Add price" className="flex flex-wrap items-end gap-3">
            <Field label="Provider" htmlFor="provider">
              <Select id="provider" name="provider" className="w-32">{PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}</Select>
            </Field>
            <Field label="Model" htmlFor="model"><Input id="model" name="model" required maxLength={128} className="w-48" placeholder="gpt-4o" /></Field>
            <Field label="Input $" htmlFor="input"><Input id="input" name="input" required inputMode="decimal" className="num w-24" placeholder="2.50" /></Field>
            <Field label="Output $" htmlFor="output"><Input id="output" name="output" required inputMode="decimal" className="num w-24" placeholder="10" /></Field>
            <Field label="Cached $" htmlFor="cached"><Input id="cached" name="cached" inputMode="decimal" className="num w-24" placeholder="1.25" /></Field>
            <Field label="Effective from (UTC)" htmlFor="effectiveFrom" hint="Empty = now"><Input id="effectiveFrom" name="effectiveFrom" type="datetime-local" className="w-52" /></Field>
            <Field label="Source / note" htmlFor="note"><Input id="note" name="note" maxLength={280} className="w-56" placeholder="pricing page, 2026-11-17" /></Field>
            <label className="flex h-9 items-center gap-2 text-sm"><input type="checkbox" name="verified" className="size-4" /> Verified</label>
          </ActionForm>
        </div>
      </Card>

      <Card className="mt-4">
        <CardHeader title="All prices" description={unverified ? `${unverified} prices in force are not verified against the provider's pricing page.` : "Every price in force is verified."} />
        <Table caption="Price table">
          <thead><tr><Th>Model</Th><Th right>Input</Th><Th right>Output</Th><Th right>Cached</Th><Th>Effective from</Th><Th>Status</Th><Th right><span className="sr-only">Actions</span></Th></tr></thead>
          <tbody>
            {list.map((p) => (
              <tr key={p.id} className={p.current ? undefined : "opacity-60"}>
                <Td className="font-medium">{p.provider}/{p.model}</Td>
                <Td right>{formatUsd(p.input_micro_per_mtok)}</Td>
                <Td right>{formatUsd(p.output_micro_per_mtok)}</Td>
                <Td right>{formatUsd(p.cached_micro_per_mtok)}</Td>
                <Td className="text-muted">{p.effective_from.toISOString().slice(0, 16).replace("T", " ")}</Td>
                <Td>
                  {p.current ? <Badge tone="money">in force</Badge> : p.effective_from > new Date() ? <Badge tone="warn">scheduled</Badge> : <Badge>superseded</Badge>}{" "}
                  {p.verified ? <Badge tone="money">verified</Badge> : <Badge tone="warn">unverified</Badge>}
                </Td>
                <Td right>
                  <form action={togglePriceVerifiedAction} className="inline">
                    <input type="hidden" name="id" value={p.id} />
                    <SubmitButton size="sm" variant="secondary">{p.verified ? "Unverify" : "Mark verified"}</SubmitButton>
                  </form>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </>
  );
}
