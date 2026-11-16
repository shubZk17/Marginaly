"use client";

import Link from "next/link";
import { useActionState } from "react";
import { SubmitButton } from "@/components/client";
import { Field, FormError, Input } from "@/components/ui";
import { loginAction, signupAction, type AuthState } from "./actions";

export function AuthForm({ mode, oauth }: { mode: "login" | "signup"; oauth: { google: boolean; github: boolean } }) {
  const [state, action] = useActionState<AuthState, FormData>(mode === "signup" ? signupAction : loginAction, {});
  const f = state.fields ?? {};
  return (
    <div className="mx-auto w-full max-w-sm">
      <h1 className="text-2xl font-semibold tracking-tight">{mode === "signup" ? "Create your workspace" : "Log in to Marginly"}</h1>
      <p className="mt-1 text-sm text-muted">
        {mode === "signup" ? "Free at launch. No card required." : "Welcome back."}
      </p>

      {oauth.google || oauth.github ? (
        <div className="mt-6 space-y-2">
          {oauth.google ? (
            <a href="/api/auth/google" className="flex h-10 items-center justify-center rounded-md border border-border bg-surface text-sm font-medium hover:border-muted">
              Continue with Google
            </a>
          ) : null}
          {oauth.github ? (
            <a href="/api/auth/github" className="flex h-10 items-center justify-center rounded-md border border-border bg-surface text-sm font-medium hover:border-muted">
              Continue with GitHub
            </a>
          ) : null}
          <p className="py-2 text-center text-xs uppercase tracking-wide text-muted">or with email</p>
        </div>
      ) : null}

      <form action={action} className="mt-6 space-y-4" noValidate={false}>
        <FormError message={state.error} />
        {mode === "signup" ? (
          <>
            <Field label="Your name" htmlFor="name">
              <Input id="name" name="name" autoComplete="name" required maxLength={120} defaultValue={f.name} />
            </Field>
            <Field label="Workspace name" htmlFor="workspace" hint="Usually your company or product.">
              <Input id="workspace" name="workspace" required maxLength={120} defaultValue={f.workspace} />
            </Field>
          </>
        ) : null}
        <Field label="Work email" htmlFor="email">
          <Input id="email" name="email" type="email" autoComplete="email" required defaultValue={f.email} />
        </Field>
        <Field label="Password" htmlFor="password" hint={mode === "signup" ? "At least 10 characters." : undefined}>
          <Input id="password" name="password" type="password" required minLength={mode === "signup" ? 10 : 1}
            autoComplete={mode === "signup" ? "new-password" : "current-password"} />
        </Field>
        <SubmitButton className="w-full" size="lg">{mode === "signup" ? "Create workspace" : "Log in"}</SubmitButton>
      </form>

      <p className="mt-6 text-center text-sm text-muted">
        {mode === "signup" ? (
          <>Already have an account? <Link href="/login" className="text-fg underline underline-offset-4">Log in</Link></>
        ) : (
          <>New to Marginly? <Link href="/signup" className="text-fg underline underline-offset-4">Create a workspace</Link></>
        )}
      </p>
    </div>
  );
}
