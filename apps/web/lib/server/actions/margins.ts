"use server";

import { usdAmountSchema, usdToMicro } from "@marginly/shared";
import { isUuid, rows, sql } from "@marginly/shared/db/client";
import { keys } from "@marginly/shared/redis";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { audit, currentProject, inWorkspace, requireWriter } from "../auth";
import { csvFields } from "../../csv";
import { redis } from "../db";
import type { ActionState } from "./workspace";

const kindSchema = z.enum(["user", "org"]);
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "pick a month");
const idSchema = z.string().trim().min(1).max(256);
const MAX_IDS = 1_000;
const MAX_CSV_ROWS = 10_000;

const first = (e: z.ZodError) => `${e.issues[0]?.path.join(".") || "input"}: ${e.issues[0]?.message}`;

/** Plan budgets cache "which plan is this entity on" for 60s; drop it so a change applies now. */
async function forgetPlans(projectId: string, kind: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await redis().del(...ids.map((id) => keys.entityPlan(projectId, kind, id))).catch(() => undefined);
}

export async function createPlanAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const project = await currentProject();
  const parsed = z.object({ name: z.string().trim().min(1).max(80), entityKind: kindSchema, priceUsd: usdAmountSchema })
    .safeParse({ name: form.get("name"), entityKind: form.get("entityKind"), priceUsd: form.get("priceUsd") });
  if (!parsed.success) return { error: first(parsed.error) };
  const p = parsed.data;
  const created = await inWorkspace(s, async (tx) => {
    const [row] = await rows<{ id: string }>(
      tx,
      sql`insert into plans (workspace_id, project_id, name, entity_kind, price_micro)
          values (${s.workspaceId}, ${project.id}, ${p.name}, ${p.entityKind}, ${usdToMicro(p.priceUsd)})
          on conflict (project_id, name) do nothing returning id`,
    );
    if (row) await audit(tx, s, "plan.create", row.id, { name: p.name, priceUsd: p.priceUsd });
    return row;
  });
  if (!created) return { error: `A plan named "${p.name}" already exists.` };
  revalidatePath("/app/margins");
  return { ok: `Plan "${p.name}" added. Assign customers to it below.` };
}

export async function deletePlanAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const project = await currentProject();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  const members = await inWorkspace(s, async (tx) => {
    const m = await rows<{ kind: string; external_id: string }>(tx, sql`select kind, external_id from entity_plans where plan_id = ${id} and project_id = ${project.id}`);
    const res = await rows(tx, sql`delete from plans where id = ${id} and project_id = ${project.id} returning id`);
    if (res.length) await audit(tx, s, "plan.delete", id);
    return m;
  });
  for (const kind of ["user", "org"]) await forgetPlans(project.id, kind, members.filter((m) => m.kind === kind).map((m) => m.external_id));
  revalidatePath("/app/margins");
}

/** Put up to 1,000 customers (comma or newline separated) on a plan, or take them off any plan. */
export async function assignPlanAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const project = await currentProject();
  const kind = kindSchema.safeParse(form.get("kind"));
  if (!kind.success) return { error: "Pick users or orgs." };
  const ids = [...new Set(String(form.get("ids") ?? "").split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
  if (!ids.length) return { error: "Enter at least one id." };
  if (ids.length > MAX_IDS) return { error: `At most ${MAX_IDS} ids at a time.` };
  if (ids.some((id) => id.length > 256)) return { error: "Ids are at most 256 characters." };
  const planId = String(form.get("planId") ?? "");
  if (planId && !isUuid(planId)) return { error: "Pick a plan." };

  const result = await inWorkspace(s, async (tx) => {
    if (!planId) {
      await tx.execute(sql`delete from entity_plans where project_id = ${project.id} and kind = ${kind.data} and external_id = any(${sql.param(ids)}::text[])`);
      await audit(tx, s, "plan.unassign", null, { kind: kind.data, count: ids.length });
      return "removed";
    }
    const [plan] = await rows<{ name: string }>(tx, sql`select name from plans where id = ${planId}::uuid and project_id = ${project.id}`);
    if (!plan) return null;
    await tx.execute(sql`
      insert into entity_plans (workspace_id, project_id, kind, external_id, plan_id)
      select ${s.workspaceId}, ${project.id}, ${kind.data}, x, ${planId}::uuid from unnest(${sql.param(ids)}::text[]) as x
      on conflict (project_id, kind, external_id) do update set plan_id = excluded.plan_id`);
    await audit(tx, s, "plan.assign", planId, { kind: kind.data, count: ids.length });
    return plan.name;
  });
  if (result === null) return { error: "That plan does not exist in this project." };
  await forgetPlans(project.id, kind.data, ids);
  revalidatePath("/app/margins");
  return { ok: result === "removed" ? `${ids.length} ${kind.data}(s) taken off their plan.` : `${ids.length} ${kind.data}(s) now on ${result}.` };
}

interface RevenueRow { kind: "user" | "org"; id: string; period: string; amountMicro: bigint }

async function upsertRevenue(source: "manual" | "csv", list: RevenueRow[]): Promise<void> {
  const s = await requireWriter();
  const project = await currentProject();
  await inWorkspace(s, async (tx) => {
    await tx.execute(sql`
      insert into revenue (workspace_id, project_id, kind, external_id, amount_micro, period, source)
      select ${s.workspaceId}, ${project.id}, k, e, a, p::date, ${source}
        from unnest(${sql.param(list.map((r) => r.kind))}::text[], ${sql.param(list.map((r) => r.id))}::text[],
                    ${sql.param(list.map((r) => r.amountMicro.toString()))}::bigint[], ${sql.param(list.map((r) => r.period))}::text[]) as t(k, e, a, p)
      on conflict (project_id, kind, external_id, period) do update set amount_micro = excluded.amount_micro, source = excluded.source`);
    await audit(tx, s, `revenue.${source}`, null, { rows: list.length });
  });
  revalidatePath("/app/margins");
}

/** Revenue for one customer in one month. Overrides the plan price for that month. */
export async function addRevenueAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const parsed = z.object({ kind: kindSchema, id: idSchema, month: monthSchema, amountUsd: usdAmountSchema })
    .safeParse({ kind: form.get("kind"), id: form.get("id"), month: form.get("month"), amountUsd: form.get("amountUsd") });
  if (!parsed.success) return { error: first(parsed.error) };
  const r = parsed.data;
  await upsertRevenue("manual", [{ kind: r.kind, id: r.id, period: `${r.month}-01`, amountMicro: usdToMicro(r.amountUsd) }]);
  return { ok: `Revenue for ${r.kind} ${r.id} in ${r.month} saved.` };
}

/**
 * CSV with a header row: `external_id,month,amount_usd` and an optional `kind` column
 * (user or org, default user). One row per customer per month; re-uploading replaces amounts.
 */
export async function importRevenueCsvAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Choose a CSV file." };
  if (file.size > 2_000_000) return { error: "The file is larger than 2 MB. Split it and upload the parts." };
  const lines = (await file.text()).replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return { error: "The file needs a header row and at least one data row." };
  if (lines.length - 1 > MAX_CSV_ROWS) return { error: `At most ${MAX_CSV_ROWS} rows per upload.` };

  const header = csvFields(lines[0]!).map((h) => h.toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const [iId, iMonth, iAmount, iKind] = [col("external_id"), col("month"), col("amount_usd"), col("kind")];
  if (iId < 0 || iMonth < 0 || iAmount < 0) return { error: "Header must include external_id, month and amount_usd (kind is optional)." };

  const list: RevenueRow[] = [];
  for (let n = 1; n < lines.length; n++) {
    const f = csvFields(lines[n]!);
    const row = z.object({ kind: kindSchema, id: idSchema, month: monthSchema, amountUsd: usdAmountSchema })
      .safeParse({ kind: iKind >= 0 && f[iKind] ? f[iKind]!.toLowerCase() : "user", id: f[iId], month: f[iMonth]?.slice(0, 7), amountUsd: f[iAmount] });
    if (!row.success) return { error: `Line ${n + 1}: ${first(row.error)}. Nothing was imported.` };
    list.push({ kind: row.data.kind, id: row.data.id, period: `${row.data.month}-01`, amountMicro: usdToMicro(row.data.amountUsd) });
  }
  await upsertRevenue("csv", list);
  return { ok: `Imported ${list.length} revenue row${list.length === 1 ? "" : "s"}.` };
}

export async function deleteRevenueAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const project = await currentProject();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  await inWorkspace(s, async (tx) => {
    const res = await rows(tx, sql`delete from revenue where id = ${id} and project_id = ${project.id} returning id`);
    if (res.length) await audit(tx, s, "revenue.delete", id);
  });
  revalidatePath("/app/margins");
}
