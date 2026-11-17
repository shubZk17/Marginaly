"use client";

import { Check, PartyPopper, Radio } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { CodeTabs } from "@/components/client";
import { buttonClass, Card } from "@/components/ui";
import { cx } from "@/lib/format";
import { PROVIDER_LABEL, snippets, type Mode, type ProviderId } from "@/lib/snippets";
import { onboardingKeyAction } from "./actions";

const STEPS = ["Provider", "Mode", "Snippet", "First event"];
const CONFETTI = ["var(--money)", "var(--warn)", "var(--info)", "var(--fg)"];

function Choice({ selected, onSelect, title, body, badge }: { selected: boolean; onSelect: () => void; title: string; body: string; badge?: string }) {
  return (
    <button type="button" role="radio" aria-checked={selected} onClick={onSelect}
      className={cx("rounded-lg border p-5 text-left transition-colors", selected ? "border-money bg-money-soft" : "border-border bg-surface hover:border-muted")}>
      <span className="flex items-center justify-between gap-2">
        <span className="text-[15px] font-semibold">{title}</span>
        {badge ? <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted">{badge}</span> : null}
      </span>
      <span className="mt-1.5 block text-sm text-muted">{body}</span>
    </button>
  );
}

export function OnboardingWizard({ collectorUrl, gatewayUrl, projectName, readOnly }: { collectorUrl: string; gatewayUrl: string; projectName: string; readOnly: boolean }) {
  const [step, setStep] = useState(0);
  const [provider, setProvider] = useState<ProviderId>("openai");
  const [mode, setMode] = useState<Mode>("sdk");
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [received, setReceived] = useState<{ events: number } | null>(null);
  const [pending, start] = useTransition();
  const since = useRef<string>(new Date().toISOString());
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
  }, [step]);

  // Step 4: poll until the first event lands.
  useEffect(() => {
    if (step !== 3 || received) return;
    let stopped = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/first-event?since=${encodeURIComponent(since.current)}`, { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as { received: boolean; events: number };
          if (data.received && !stopped) setReceived({ events: data.events });
        }
      } catch {
        // transient network error: keep polling
      }
    };
    void poll();
    const id = setInterval(poll, 2000);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [step, received]);

  const toSnippet = () => {
    if (key) return setStep(2);
    setError(null);
    start(async () => {
      const res = await onboardingKeyAction();
      if (res.error || !res.secret) setError(res.error ?? "Could not create a key.");
      else {
        setKey(res.secret);
        setStep(2);
      }
    });
  };

  const shownKey = key ?? "mk_live_your_project_key";
  const tabs = snippets(provider, mode, { key: shownKey, collectorUrl, gatewayUrl });

  return (
    <div className="mx-auto max-w-3xl">
      <ol aria-label="Setup progress" className="mb-8 flex items-center gap-2 text-[13px]">
        {STEPS.map((label, i) => (
          <li key={label} className="flex items-center gap-2" aria-current={i === step ? "step" : undefined}>
            <span className={cx("num grid size-6 place-items-center rounded-full border text-xs", i < step ? "border-money bg-money text-money-fg" : i === step ? "border-money text-money" : "border-border text-muted")}>
              {i < step ? <Check size={13} aria-hidden="true" /> : i + 1}
            </span>
            <span className={cx("hidden sm:inline", i === step ? "font-medium text-fg" : "text-muted")}>{label}</span>
            {i < STEPS.length - 1 ? <span className="mx-1 h-px w-6 bg-border sm:w-10" aria-hidden="true" /> : null}
          </li>
        ))}
      </ol>

      {step === 0 ? (
        <section aria-labelledby="s1">
          <h1 id="s1" ref={heading} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">Which provider do you call first?</h1>
          <p className="mt-1 text-sm text-muted">You can add the others later. Setting up “{projectName}”.</p>
          <div role="radiogroup" aria-label="Provider" className="mt-6 grid gap-3 sm:grid-cols-3">
            {(Object.keys(PROVIDER_LABEL) as ProviderId[]).map((p) => (
              <Choice key={p} selected={provider === p} onSelect={() => setProvider(p)} title={PROVIDER_LABEL[p]}
                body={p === "openai" ? "Chat Completions and Responses API." : p === "anthropic" ? "Messages API, streaming included." : "generateContent, streaming included."} />
            ))}
          </div>
          <div className="mt-8 flex justify-end"><button type="button" className={buttonClass("primary")} onClick={() => setStep(1)}>Continue</button></div>
        </section>
      ) : null}

      {step === 1 ? (
        <section aria-labelledby="s2">
          <h1 id="s2" ref={heading} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">How should Marginly see your usage?</h1>
          <p className="mt-1 text-sm text-muted">Both modes record metadata only: never prompts or responses.</p>
          <div role="radiogroup" aria-label="Integration mode" className="mt-6 grid gap-3 sm:grid-cols-2">
            <Choice selected={mode === "sdk"} onSelect={() => setMode("sdk")} title="SDK" badge="Recommended"
              body="Wrap your existing client in one line. Calls still go straight to the provider. Hard caps are best-effort: enforced from a cached budget snapshot." />
            <Choice selected={mode === "gateway"} onSelect={() => setMode("gateway")} title="Gateway"
              body="Point your client at Marginly's proxy. Strict hard caps: spend is reserved before each call is forwarded. Requires saving your provider key in Connections." />
          </div>
          <p role="alert" className="mt-4 min-h-5 text-sm text-danger">{error}</p>
          <div className="mt-4 flex justify-between">
            <button type="button" className={buttonClass("ghost")} onClick={() => setStep(0)}>Back</button>
            <button type="button" className={buttonClass("primary")} onClick={toSnippet} disabled={pending || readOnly} aria-busy={pending}>
              {pending ? "Creating your key…" : readOnly ? "Read-only session" : "Create key and show snippet"}
            </button>
          </div>
        </section>
      ) : null}

      {step === 2 ? (
        <section aria-labelledby="s3">
          <h1 id="s3" ref={heading} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">Copy this into your app</h1>
          <p className="mt-1 text-sm text-muted">
            Your project key is already filled in. <strong className="font-medium text-warn">It is shown only once</strong>: store it in your secrets
            manager. You can create more keys in Connections.
          </p>
          {mode === "gateway" ? (
            <p className="mt-3 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-sm">
              Gateway mode needs your {PROVIDER_LABEL[provider]} API key.{" "}
              <Link href="/app/connections" className="underline underline-offset-4">Save it in Connections</Link> before sending traffic.
            </p>
          ) : null}
          <div className="mt-5"><CodeTabs tabs={tabs} /></div>
          <div className="mt-8 flex justify-between">
            <button type="button" className={buttonClass("ghost")} onClick={() => setStep(1)}>Back</button>
            <button type="button" className={buttonClass("primary")} onClick={() => { since.current = new Date(Date.now() - 60_000).toISOString(); setStep(3); }}>
              I have added it
            </button>
          </div>
        </section>
      ) : null}

      {step === 3 ? (
        <section aria-labelledby="s4" aria-live="polite">
          {received ? (
            <Card className="relative overflow-hidden p-10 text-center">
              <div className="confetti" aria-hidden="true">
                {Array.from({ length: 28 }, (_, i) => (
                  <i key={i} style={{ background: CONFETTI[i % CONFETTI.length], ["--dx" as string]: `${Math.cos(i * 0.9) * (90 + (i % 5) * 40)}px`, ["--dy" as string]: `${Math.sin(i * 0.9) * (70 + (i % 4) * 35) - 40}px`, animationDelay: `${(i % 7) * 30}ms` }} />
                ))}
              </div>
              <span className="mx-auto grid size-14 place-items-center rounded-full bg-money text-money-fg"><PartyPopper size={26} aria-hidden="true" /></span>
              <h1 id="s4" ref={heading} tabIndex={-1} className="mt-5 text-2xl font-semibold tracking-tight outline-none">First event received</h1>
              <p className="mx-auto mt-2 max-w-md text-sm text-muted">
                Marginly is now tracking this project{received.events > 1 ? ` (${received.events.toLocaleString("en-US")} events so far)` : ""}. Next: set a budget so nobody can surprise you.
              </p>
              <div className="mt-6 flex justify-center gap-3">
                <Link href="/app/overview" className={buttonClass("primary")}>Open the dashboard</Link>
                <Link href="/app/budgets" className={buttonClass("secondary")}>Create a budget</Link>
              </div>
            </Card>
          ) : (
            <Card className="p-10 text-center">
              <span className="pulse-ring mx-auto grid size-14 place-items-center rounded-full border border-money text-money"><Radio size={24} aria-hidden="true" /></span>
              <h1 id="s4" ref={heading} tabIndex={-1} className="mt-5 text-xl font-semibold tracking-tight outline-none">Waiting for your first event…</h1>
              <p className="mx-auto mt-2 max-w-md text-sm text-muted">
                Make one LLM call through the wrapped client (or run the curl snippet). This page updates by itself, usually within a few seconds.
              </p>
              <div className="mt-6 flex justify-center gap-3">
                <button type="button" className={buttonClass("secondary")} onClick={() => setStep(2)}>Show the snippet again</button>
                <Link href="/app/overview" className={buttonClass("ghost")}>Skip for now</Link>
              </div>
            </Card>
          )}
        </section>
      ) : null}
    </div>
  );
}
