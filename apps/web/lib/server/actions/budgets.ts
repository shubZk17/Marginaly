"use server";

import { budgetInputSchema, overrideInputSchema, usdToMicro } from "@marginly/shared";
import { isUuid, rows, sql } from "@marginly/shared/db/client";
import { invalidateProjectConfig } from "@marginly/shared/project-config";
import { revalidatePath } from "next/cache";
import { audit, currentProject, inWorkspace, requireSession, requireWriter } from "../auth";
import { redis } from "../db";
import { previewBudget, type BudgetPreview } from "../queries";
import type { ActionState } from "./workspace";

function parseBudget(form: FormData) {
  return budgetInputSchema.safeParse({
    name: form.get("name"),
    scope: form.get("scope"),
    scopeValue: form.get("scopeValue"),
    window: form.get("window"),
    thresholdUsd: form.get("thresholdUsd"),
    action: form.get("action"),
    failMode: form.get("failMode") ?? "open",
  });
}

/** Live "would have affected N users in the last 30 days" for the rule builder. Read-only. */
export async function previewBudgetAction(input: { scope: string; scopeValue: string; window: string; thresholdUsd: string }): Promise<BudgetPreview | { error: string }> {
  const s = await requireSession();
  const project = await currentProject();
  const parsed = budgetInputSchema.safeParse({ ...input, name: "preview", action: "soft", failMode: "open" });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "invalid" };
  let thresholdMicro: bigint;
  try {
    thresholdMicro = usdToMicro(parsed.data.thresholdUsd);
  } catch {
    return { error: "enter a dollar amount" };
  }
  if (thresholdMicro <= 0n) return { error: "amount must be greater than zero" };
  if (parsed.data.scope === "plan" && !isUuid(parsed.data.scopeValue)) return { error: "pick a plan" };
  return inWorkspace(s, (tx) => previewBudget(tx, project.id, { scope: parsed.data.scope, scopeValue: parsed.data.scopeValue, window: parsed.data.window, thresholdMicro }));
}

export async function createBudgetAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const project = await currentProject();
  const parsed = parseBudget(form);
  if (!parsed.success) return { error: `${parsed.error.issues[0]?.path.join(".") || "budget"}: ${parsed.error.issues[0]?.message}` };
  const b = parsed.data;
  const thresholdMicro = usdToMicro(b.thresholdUsd);
  if (thresholdMicro <= 0n) return { error: "The limit must be greater than $0." };
  if (b.scope === "plan" && !isUuid(b.scopeValue)) return { error: "Pick a plan for this budget." };
  if (b.failMode === "closed" && b.action !== "hard") return { error: "Fail-closed only applies to hard caps." };

  const created = await inWorkspace(s, async (tx) => {
    if (b.scope === "plan") {
      const plan = await rows(tx, sql`select 1 from plans where id = ${b.scopeValue}::uuid and project_id = ${project.id}`);
      if (!plan.length) return null;
    }
    const [row] = await rows<{ id: string }>(
      tx,
      sql`insert into budgets (workspace_id, project_id, name, scope, scope_value, "window", threshold_micro, action, fail_mode)
          values (${s.workspaceId}, ${project.id}, ${b.name}, ${b.scope}, ${b.scopeValue}, ${b.window}, ${thresholdMicro}, ${b.action}, ${b.failMode})
          returning id`,
    );
    await audit(tx, s, "budget.create", row!.id, { ...b, thresholdMicro: thresholdMicro.toString() });
    return row!.id;
  });
  if (!created) return { error: "That plan does not exist in this project." };
  await invalidateProjectConfig(redis(), project.id);
  revalidatePath("/app/budgets");
  return { ok: `Budget "${b.name}" is live. Enforcement starts within a few seconds.` };
}

export async function toggleBudgetAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const project = await currentProject();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  await inWorkspace(s, async (tx) => {
    const res = await rows<{ enabled: boolean }>(tx, sql`update budgets set enabled = not enabled where id = ${id} and project_id = ${project.id} returning enabled`);
    if (res.length) await audit(tx, s, res[0]!.enabled ? "budget.enable" : "budget.disable", id);
  });
  await invalidateProjectConfig(redis(), project.id);
  revalidatePath("/app/budgets");
}

export async function deleteBudgetAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const project = await currentProject();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  await inWorkspace(s, async (tx) => {
    await tx.execute(sql`delete from budgets where id = ${id} and project_id = ${project.id}`);
    await audit(tx, s, "budget.delete", id);
  });
  await invalidateProjectConfig(redis(), project.id);
  revalidatePath("/app/budgets");
}

/** Allowlist, VIP, temporary raise (with expiry) or manual block for one user / org / feature. */
export async function createOverrideAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const s = await requireWriter();
  const project = await currentProject();
  const parsed = overrideInputSchema.safeParse({
    dimension: form.get("dimension"),
    value: String(form.get("value") ?? "").trim(),
    kind: form.get("kind"),
    raiseUsd: form.get("raiseUsd"),
    expiresInHours: form.get("expiresInHours"),
    reason: form.get("reason"),
  });
  if (!parsed.success) return { error: `${parsed.error.issues[0]?.path.join(".") || "override"}: ${parsed.error.issues[0]?.message}` };
  const o = parsed.data;
  const raiseMicro = o.kind === "raise" && o.raiseUsd ? usdToMicro(o.raiseUsd) : null;
  const expires = o.expiresInHours ? new Date(Date.now() + o.expiresInHours * 3_600_000).toISOString() : null;
  await inWorkspace(s, async (tx) => {
    const [row] = await rows<{ id: string }>(
      tx,
      sql`insert into budget_overrides (workspace_id, project_id, dimension, value, kind, raise_micro, expires_at, reason, created_by)
          values (${s.workspaceId}, ${project.id}, ${o.dimension}, ${o.value}, ${o.kind}, ${raiseMicro}, ${expires}::timestamptz, ${o.reason}, ${s.email})
          returning id`,
    );
    await audit(tx, s, `override.${o.kind}`, row!.id, { dimension: o.dimension, value: o.value, expires });
  });
  await invalidateProjectConfig(redis(), project.id);
  revalidatePath("/app/budgets");
  revalidatePath(`/app/users/${encodeURIComponent(o.value)}`);
  return { ok: o.kind === "block" ? `${o.dimension} ${o.value} is blocked.` : `Override added for ${o.dimension} ${o.value}.` };
}

/** Remove an override. For kind = block this is "unblock". */
export async function deleteOverrideAction(form: FormData): Promise<void> {
  const s = await requireWriter();
  const project = await currentProject();
  const id = String(form.get("id"));
  if (!isUuid(id)) return;
  await inWorkspace(s, async (tx) => {
    const res = await rows<{ kind: string; value: string }>(tx, sql`delete from budget_overrides where id = ${id} and project_id = ${project.id} returning kind, value`);
    if (res.length) await audit(tx, s, res[0]!.kind === "block" ? "override.unblock" : "override.delete", id, { value: res[0]!.value });
  });
  await invalidateProjectConfig(redis(), project.id);
  revalidatePath("/app/budgets");
}
