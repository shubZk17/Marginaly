"use client";

import { ShieldAlert, Users } from "lucide-react";
import { useActionState, useEffect, useRef, useState } from "react";
import { createBudgetAction, previewBudgetAction } from "@/lib/server/actions/budgets";
import type { ActionState } from "@/lib/server/actions/workspace";
import { SubmitButton } from "./client";
import { FormError } from "./ui";

const inline = "h-9 rounded-md border border-border bg-bg px-2.5 text-sm text-fg focus-visible:outline-2";

const SCOPES = [
  { value: "user", each: "each user", one: "user", noun: "users" },
  { value: "org", each: "each org", one: "org", noun: "orgs" },
  { value: "feature", each: "each feature", one: "feature", noun: "features" },
  { value: "plan", each: "each customer on plan", one: "plan", noun: "customers" },
  { value: "project", each: "the whole project", one: "project", noun: "" },
] as const;

type Preview = { count: number; unit: string; examples: string[] } | { error: string } | null;

/**
 * Plain-language rule builder: the form reads as one sentence, and the preview underneath
 * answers "who would this have hit in the last 30 days?" before the rule is saved.
 */
export function BudgetBuilder({ plans, readOnly }: { plans: { id: string; name: string }[]; readOnly: boolean }) {
  const [state, formAction] = useActionState<ActionState, FormData>(createBudgetAction, {});
  const [scope, setScope] = useState<(typeof SCOPES)[number]["value"]>("user");
  const [target, setTarget] = useState("");
  const [planId, setPlanId] = useState(plans[0]?.id ?? "");
  const [window, setWindow] = useState<"day" | "month">("day");
  const [amount, setAmount] = useState("25");
  const [action, setAction] = useState<"soft" | "hard">("soft");
  const [failMode, setFailMode] = useState<"open" | "closed">("open");
  const [preview, setPreview] = useState<Preview>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const scopeValue = scope === "plan" ? planId : scope === "project" ? "" : target.trim();
  const spec = SCOPES.find((s) => s.value === scope)!;

  // Debounced live preview; stale responses are ignored.
  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await previewBudgetAction({ scope, scopeValue, window, thresholdUsd: amount });
        if (mine === seq.current) setPreview(res);
      } catch {
        if (mine === seq.current) setPreview({ error: "preview unavailable" });
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [scope, scopeValue, window, amount]);

  const who = scope === "project" ? "the whole project" : scope === "plan" ? `each customer on ${plans.find((p) => p.id === planId)?.name ?? "the plan"}` : target.trim() ? `${spec.one} ${target.trim()}` : spec.each;
  const defaultName = `${who.charAt(0).toUpperCase()}${who.slice(1)}: $${amount || "0"}/${window} ${action} cap`;

  return (
    <form action={formAction} className="space-y-5 px-5 py-5">
      <fieldset disabled={readOnly} className="space-y-5">
        <legend className="sr-only">New budget</legend>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-3 text-[15px] leading-relaxed">
          <span>Limit</span>
          <label className="sr-only" htmlFor="b-scope">Who the limit applies to</label>
          <select id="b-scope" name="scope" value={scope} onChange={(e) => setScope(e.target.value as typeof scope)} className={inline}>
            {SCOPES.map((s) => <option key={s.value} value={s.value} disabled={s.value === "plan" && plans.length === 0}>{s.each}{s.value === "plan" && plans.length === 0 ? " (add a plan in Margins first)" : ""}</option>)}
          </select>
          {scope === "plan" ? (
            <>
              <label className="sr-only" htmlFor="b-plan">Plan</label>
              <select id="b-plan" value={planId} onChange={(e) => setPlanId(e.target.value)} className={inline}>
                {plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </>
          ) : scope !== "project" ? (
            <>
              <label className="sr-only" htmlFor="b-target">Only this {spec.one} (optional)</label>
              <input id="b-target" value={target} onChange={(e) => setTarget(e.target.value)} placeholder={`or only one ${spec.one} id`} maxLength={256} className={`${inline} w-48`} />
            </>
          ) : null}
          <input type="hidden" name="scopeValue" value={scopeValue} />
          <span>to</span>
          <span className="relative">
            <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" aria-hidden="true">$</span>
            <label className="sr-only" htmlFor="b-amount">Limit in US dollars</label>
            <input id="b-amount" name="thresholdUsd" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" required className={`${inline} num w-28 pl-6`} />
          </span>
          <span>per</span>
          <label className="sr-only" htmlFor="b-window">Window</label>
          <select id="b-window" name="window" value={window} onChange={(e) => setWindow(e.target.value as "day" | "month")} className={inline}>
            <option value="day">day (UTC)</option>
            <option value="month">calendar month (UTC)</option>
          </select>
          <span>and when it is reached</span>
          <label className="sr-only" htmlFor="b-action">What happens at the limit</label>
          <select id="b-action" name="action" value={action} onChange={(e) => { setAction(e.target.value as "soft" | "hard"); if (e.target.value === "soft") setFailMode("open"); }} className={inline}>
            <option value="soft">alert me (soft cap)</option>
            <option value="hard">block further calls (hard cap)</option>
          </select>
          <span>.</span>
        </p>

        {action === "hard" ? (
          <div className="rounded-md border border-warn/30 bg-warn-soft px-4 py-3 text-sm">
            <p className="flex items-center gap-2 font-medium"><ShieldAlert size={15} className="text-warn" aria-hidden="true" /> Hard cap behaviour</p>
            <p className="mt-1 text-muted">
              Gateway mode enforces this strictly (spend is reserved before each call). SDK mode is best-effort: it enforces from a cached snapshot,
              so a short burst can overshoot before the next sync.
            </p>
            <label htmlFor="b-fail" className="mt-3 flex flex-wrap items-center gap-2">
              If Marginly cannot be reached:
              <select id="b-fail" name="failMode" value={failMode} onChange={(e) => setFailMode(e.target.value as "open" | "closed")} className={inline}>
                <option value="open">let calls through (fail-open, recommended)</option>
                <option value="closed">block calls (fail-closed)</option>
              </select>
            </label>
          </div>
        ) : <input type="hidden" name="failMode" value="open" />}

        <div className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-bg px-4 py-3 text-sm" aria-live="polite" aria-busy={loading}>
          <Users size={16} className="shrink-0 text-muted" aria-hidden="true" />
          {preview === null ? (
            <span className="text-muted">Checking the last 30 days…</span>
          ) : "error" in preview ? (
            <span className="text-muted">Preview: {preview.error}.</span>
          ) : (
            <span className={loading ? "opacity-60" : undefined}>
              This rule <strong className="font-semibold">would have affected <span className="num">{preview.count.toLocaleString("en-US")}</span> {preview.unit}</strong> in the last 30 days
              {preview.examples.length ? <span className="text-muted">: {preview.examples.join(", ")}{preview.count > preview.examples.length ? "…" : ""}</span> : null}.
              <span className="ml-1 text-muted">Alerts fire at 50%, 80% and 100%.</span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[260px] flex-1 space-y-1.5">
            <label htmlFor="b-name" className="block text-[13px] font-medium">Name</label>
            <input id="b-name" name="name" key={defaultName} defaultValue={defaultName} required maxLength={120} className={`${inline} w-full`} />
          </div>
          <SubmitButton>{readOnly ? "Read-only" : "Create budget"}</SubmitButton>
        </div>
      </fieldset>
      <FormError message={state.error} />
      {state.ok ? <p role="status" className="text-sm text-money">{state.ok}</p> : null}
    </form>
  );
}
