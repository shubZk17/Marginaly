"use client";

import { KeyRound } from "lucide-react";
import { useActionState, type ReactNode } from "react";
import type { ActionState } from "@/lib/server/actions/workspace";
import { CopyButton, SubmitButton } from "./client";
import { FormError } from "./ui";

type Action = (prev: ActionState, form: FormData) => Promise<ActionState>;

/** A one-time secret (project key, webhook signing secret) with a copy button. */
export function SecretReveal({ secret, note }: { secret: string; note: string }) {
  return (
    <div role="status" className="rounded-lg border border-money/40 bg-money-soft p-4">
      <p className="flex items-center gap-2 text-sm font-medium"><KeyRound size={15} aria-hidden="true" /> {note}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded border border-border bg-bg px-3 py-2 text-[13px]">{secret}</code>
        <CopyButton text={secret} />
      </div>
    </div>
  );
}

/**
 * Form bound to a server action that returns { error | ok | secret }. Shows the result inline
 * and announces it to assistive technology.
 */
export function ActionForm({
  action, children, submit, submitVariant = "primary", className, disabled,
}: {
  action: Action;
  children?: ReactNode;
  submit: string;
  submitVariant?: "primary" | "secondary" | "danger";
  className?: string;
  disabled?: boolean;
}) {
  const [state, formAction] = useActionState<ActionState, FormData>(action, {});
  return (
    <form action={formAction} className={className ?? "space-y-4"}>
      {children}
      <FormError message={state.error} />
      {state.secret ? <SecretReveal secret={state.secret} note={state.ok ?? "Copy this now: it will not be shown again."} /> : null}
      {state.ok && !state.secret ? <p role="status" className="text-sm text-money">{state.ok}</p> : null}
      <fieldset disabled={disabled} className="contents">
        <SubmitButton variant={submitVariant} size="sm">{disabled ? "Read-only" : submit}</SubmitButton>
      </fieldset>
    </form>
  );
}
