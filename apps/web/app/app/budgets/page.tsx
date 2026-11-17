import { formatUsd, loopDetectorConfigSchema, microToUsdString } from "@marginly/shared";
import { rows, sql } from "@marginly/shared/db/client";
import { Ban, ShieldAlert, ShieldCheck } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { ActionForm } from "@/components/action-forms";
import { BudgetBuilder } from "@/components/budget-builder";
import { SubmitButton } from "@/components/client";
import { ExportLink } from "@/components/export-link";
import { Badge, Card, CardHeader, EmptyState, Field, Input, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { createOverrideAction, deleteBudgetAction, deleteOverrideAction, toggleBudgetAction } from "@/lib/server/actions/budgets";
import { saveDetectorAction } from "@/lib/server/actions/workspace";
import { currentProject, inWorkspace, requireSession } from "@/lib/server/auth";
import { budgetLive, listBudgets, listOverrides, type BudgetRow } from "@/lib/server/budget-status";

export const metadata: Metadata = { title: "Budgets" };

function describe(b: BudgetRow): string {
  const who =
    b.scope === "project" ? "The whole project"
      : b.scope === "plan" ? `Each customer on ${b.planName ?? "a deleted plan"}`
      : b.scopeValue ? `${b.scope} ${b.scopeValue}` : `Each ${b.scope}`;
  return `${who}: ${formatUsd(b.thresholdMicro)} per ${b.window}`;
}

const OVERRIDE_LABEL = { allowlist: "Allowlisted", vip: "VIP (never blocked)", raise: "Temporary raise", block: "Blocked" } as const;

function untilText(d: Date | null): string {
  if (!d) return "no expiry";
  const mins = Math.max(0, Math.round((d.getTime() - Date.now()) / 60_000));
  return mins < 60 ? `expires in ${mins} min` : mins < 2880 ? `expires in ${Math.round(mins / 60)} h` : `expires ${d.toISOString().slice(0, 10)}`;
}

export default async function BudgetsPage() {
  const session = await requireSession();
  const project = await currentProject();
  const { budgets, overrides, plans, detectorRaw } = await inWorkspace(session, async (tx) => ({
    budgets: await listBudgets(tx, project.id),
    overrides: await listOverrides(tx, project.id),
    plans: await rows<{ id: string; name: string }>(tx, sql`select id, name from plans where project_id = ${project.id} order by name`),
    detectorRaw: (await rows<{ settings: { loopDetector?: unknown } }>(tx, sql`select settings from projects where id = ${project.id}`))[0]?.settings?.loopDetector,
  }));
  const live = await Promise.all(budgets.map((b) => (b.enabled ? budgetLive(b, overrides) : null)));
  const detector = loopDetectorConfigSchema.parse(detectorRaw ?? {});
  const blocks = overrides.filter((o) => o.kind === "block");
  const others = overrides.filter((o) => o.kind !== "block");
  const ro = session.readOnly;

  return (
    <>
      <PageHeader title="Budgets" description="Caps per user, org, plan, feature or project. Soft caps alert; hard caps stop the call."
        actions={<ExportLink table="budgets" />} />

      {blocks.length ? (
        <Card className="mb-4 border-danger/40">
          <CardHeader title={<span className="flex items-center gap-2"><Ban size={15} className="text-danger" aria-hidden="true" /> Blocked right now</span>}
            description="Calls with these tags are refused by the SDK and the gateway until unblocked or expired." />
          <Table caption="Active blocks">
            <thead><tr><Th>Tag</Th><Th>Reason</Th><Th>Blocked by</Th><Th right>Expires</Th><Th right>Actions</Th></tr></thead>
            <tbody>
              {blocks.map((o) => (
                <tr key={o.id}>
                  <Td className="font-medium">{o.dimension} {o.value}</Td>
                  <Td className="text-muted">{o.reason ?? "—"}</Td>
                  <Td>{o.createdBy === "loop-detector" ? <Badge tone="warn">Runaway-loop detector</Badge> : <span className="text-muted">{o.createdBy}</span>}</Td>
                  <Td right className="text-muted">{untilText(o.expiresAt)}</Td>
                  <Td right>
                    {ro ? null : (
                      <form action={deleteOverrideAction} className="inline">
                        <input type="hidden" name="id" value={o.id} />
                        <SubmitButton variant="secondary" size="sm">Unblock</SubmitButton>
                      </form>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      ) : null}

      <Card>
        <CardHeader title="New budget" description="Build the rule as a sentence. The preview shows who it would have hit over the last 30 days before you save it." />
        <BudgetBuilder plans={plans} readOnly={ro} />
      </Card>

      {budgets.length === 0 ? (
        <div className="mt-4">
          <EmptyState title="No budgets yet"
            body="Start with a soft cap per user: you get alerts at 50, 80 and 100% without blocking anyone. Switch to a hard cap once you trust the numbers."
            sample={
              <Table caption="Sample budgets">
                <thead><tr><Th>Rule</Th><Th>Type</Th><Th right>Status</Th></tr></thead>
                <tbody>
                  <tr><Td>Each user: $25.00 per day</Td><Td><Badge tone="warn">Soft cap</Badge></Td><Td right>2 near limit</Td></tr>
                  <tr><Td>Each customer on Free: $10.00 per month</Td><Td><Badge tone="danger">Hard cap</Badge></Td><Td right>1 blocked</Td></tr>
                </tbody>
              </Table>
            } />
        </div>
      ) : (
        <Card className="mt-4">
          <CardHeader title="Active budgets" description="Live usage comes from Redis counters, reconciled against Postgres every two minutes." />
          <Table caption="Budgets">
            <thead><tr><Th>Budget</Th><Th>Type</Th><Th>Right now</Th><Th right>Resets</Th><Th right>Actions</Th></tr></thead>
            <tbody>
              {budgets.map((b, i) => {
                const l = live[i];
                const top = l?.hot[0];
                return (
                  <tr key={b.id} className={b.enabled ? undefined : "opacity-60"}>
                    <Td>
                      <p className="font-medium">{b.name}</p>
                      <p className="num text-[13px] text-muted">{describe(b)}</p>
                    </Td>
                    <Td>
                      {b.action === "hard"
                        ? <Badge tone="danger"><ShieldAlert size={12} aria-hidden="true" /> Hard cap{b.failMode === "closed" ? " · fail-closed" : ""}</Badge>
                        : <Badge tone="warn"><ShieldCheck size={12} aria-hidden="true" /> Soft cap</Badge>}
                    </Td>
                    <Td>
                      {!b.enabled ? <span className="text-muted">Paused</span>
                        : !l?.available ? <span className="text-muted">Live usage unavailable</span>
                        : l.exceeded + l.near === 0 && !top ? <span className="text-muted">Nobody past 50%</span>
                        : (
                          <div className="text-[13px]">
                            <p>
                              {l.exceeded ? <span className="font-medium text-danger">{l.exceeded} {b.action === "hard" ? "blocked" : "over limit"}</span> : null}
                              {l.exceeded && l.near ? " · " : null}
                              {l.near ? <span className="font-medium text-warn">{l.near} near limit</span> : null}
                              {!l.exceeded && !l.near ? <span className="text-muted">{l.hot.length} past 50%</span> : null}
                            </p>
                            {top ? (
                              <p className="num text-muted">
                                Highest: {b.scope === "user" || (b.scope === "plan" && top.label !== "whole project")
                                  ? <Link href={`/app/users/${encodeURIComponent(top.label)}`} className="hover:underline">{top.label}</Link>
                                  : top.label}{" "}
                                at {formatUsd(top.spent)} of {formatUsd(top.limit)}{top.exempt ? " (allowlisted)" : ""}
                              </p>
                            ) : null}
                          </div>
                        )}
                    </Td>
                    <Td right className="text-muted">{l ? `${l.resetAt.toISOString().slice(0, 10)} UTC` : "—"}</Td>
                    <Td right>
                      {ro ? null : (
                        <div className="flex justify-end gap-2">
                          <form action={toggleBudgetAction}>
                            <input type="hidden" name="id" value={b.id} />
                            <SubmitButton variant="secondary" size="sm">{b.enabled ? "Pause" : "Resume"}</SubmitButton>
                          </form>
                          <form action={deleteBudgetAction}>
                            <input type="hidden" name="id" value={b.id} />
                            <SubmitButton variant="danger" size="sm">Delete</SubmitButton>
                          </form>
                        </div>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </Card>
      )}

      <Card className="mt-4">
        <CardHeader title="Per-customer overrides" action={<ExportLink table="overrides" />}
          description="Allowlist: exempt from budgets. VIP: hard caps only alert, never block. Raise: a higher limit until it expires. Block: refuse calls now." />
        {others.length ? (
          <Table caption="Overrides">
            <thead><tr><Th>Tag</Th><Th>Override</Th><Th>Reason</Th><Th right>Expires</Th><Th right>Added</Th><Th right>Actions</Th></tr></thead>
            <tbody>
              {others.map((o) => (
                <tr key={o.id}>
                  <Td className="font-medium">{o.dimension} {o.value}</Td>
                  <Td><Badge tone={o.kind === "raise" ? "warn" : "money"}>{OVERRIDE_LABEL[o.kind]}{o.raiseMicro !== null ? ` to ${formatUsd(o.raiseMicro)}` : ""}</Badge></Td>
                  <Td className="text-muted">{o.reason ?? "—"}</Td>
                  <Td right className="text-muted">{untilText(o.expiresAt)}</Td>
                  <Td right className="text-muted">{relativeTime(o.createdAt)}</Td>
                  <Td right>
                    {ro ? null : (
                      <form action={deleteOverrideAction} className="inline">
                        <input type="hidden" name="id" value={o.id} />
                        <SubmitButton variant="danger" size="sm">Remove</SubmitButton>
                      </form>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : <p className="px-5 py-5 text-sm text-muted">No overrides. Every customer follows the budgets above.</p>}
        <div className="border-t border-border px-5 py-4">
          <ActionForm action={createOverrideAction} submit="Add override" disabled={ro} className="flex flex-wrap items-end gap-3">
            <Field label="Applies to" htmlFor="o-dim">
              <Select id="o-dim" name="dimension" defaultValue="user" className="w-28"><option value="user">User</option><option value="org">Org</option><option value="feature">Feature</option></Select>
            </Field>
            <Field label="Id" htmlFor="o-value"><Input id="o-value" name="value" required maxLength={256} className="w-48" placeholder="user_123" /></Field>
            <Field label="Override" htmlFor="o-kind">
              <Select id="o-kind" name="kind" defaultValue="allowlist" className="w-44">
                <option value="allowlist">Allowlist</option><option value="vip">VIP (never block)</option><option value="raise">Temporary raise</option><option value="block">Block now</option>
              </Select>
            </Field>
            <Field label="Raise limit to ($)" htmlFor="o-raise" hint="Raise only"><Input id="o-raise" name="raiseUsd" inputMode="decimal" className="num w-28" placeholder="100" /></Field>
            <Field label="Expires in (hours)" htmlFor="o-exp" hint="Empty = never"><Input id="o-exp" name="expiresInHours" type="number" min={1} max={8760} className="num w-28" placeholder="24" /></Field>
            <Field label="Reason" htmlFor="o-reason"><Input id="o-reason" name="reason" maxLength={280} className="w-56" placeholder="Launch week" /></Field>
          </ActionForm>
        </div>
      </Card>

      <Card className="mt-4">
        <CardHeader title="Runaway-loop detector"
          description="Watches every user and feature minute by minute. Fires when a tag exceeds a multiple of its own trailing 7-day average AND an absolute floor, so quiet tags do not trip on normal use." />
        <div className="px-5 py-4">
          <ActionForm action={saveDetectorAction} submit="Save detector" disabled={ro} className="space-y-4">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="enabled" defaultChecked={detector.enabled} className="size-4 accent-[var(--money)]" /> Enabled
            </label>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Trigger at (x baseline)" htmlFor="d-mult"><Input id="d-mult" name="multiplier" type="number" min={2} max={1000} step="0.5" defaultValue={detector.multiplier} className="num w-32" /></Field>
              <Field label="Cost floor ($ per minute)" htmlFor="d-cost"><Input id="d-cost" name="floorCostUsd" inputMode="decimal" defaultValue={microToUsdString(BigInt(detector.floorCostMicro), 2)} className="num w-36" /></Field>
              <Field label="Request floor (per minute)" htmlFor="d-req"><Input id="d-req" name="floorRequests" type="number" min={1} defaultValue={detector.floorRequests} className="num w-36" /></Field>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex h-9 items-center gap-2 text-sm">
                <input type="checkbox" name="autoBlock" defaultChecked={detector.autoBlock} className="size-4 accent-[var(--warn)]" /> Also block the tag automatically
              </label>
              <Field label="Auto-block for (minutes)" htmlFor="d-block"><Input id="d-block" name="blockMinutes" type="number" min={1} max={10080} defaultValue={detector.blockMinutes} className="num w-36" /></Field>
            </div>
          </ActionForm>
        </div>
      </Card>
    </>
  );
}
