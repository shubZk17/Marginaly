"use client";

import { Check, Copy, Moon, Sun } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { buttonClass } from "./ui";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Counts from the previous value to the new one. `cents` is an integer so no float drift accumulates. */
export function AnimatedMoney({ cents, className }: { cents: number; className?: string }) {
  const [shown, setShown] = useState(cents);
  const from = useRef(cents);
  useEffect(() => {
    if (prefersReducedMotion() || from.current === cents) {
      from.current = cents;
      setShown(cents);
      return;
    }
    const start = from.current;
    const t0 = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / 600);
      const eased = 1 - (1 - p) ** 3;
      setShown(Math.round(start + (cents - start) * eased));
      if (p < 1) raf = requestAnimationFrame(tick);
      else from.current = cents;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [cents]);
  const dollars = Math.trunc(shown / 100).toLocaleString("en-US");
  const rest = String(Math.abs(shown) % 100).padStart(2, "0");
  return (
    <span className={`num ${className ?? ""}`}>
      ${dollars}.{rest}
    </span>
  );
}

/** Hero ticker: a made-up spend counter that climbs in bursts, the way a real LLM bill does. */
export function CostTicker() {
  const [cents, setCents] = useState(1_284_217);
  useEffect(() => {
    if (prefersReducedMotion()) return;
    const id = setInterval(() => setCents((c) => c + 3 + Math.floor(Math.random() * (Math.random() < 0.15 ? 900 : 60))), 1100);
    return () => clearInterval(id);
  }, []);
  return <AnimatedMoney cents={cents} />;
}

export function ThemeToggle({ initial }: { initial: "dark" | "light" }) {
  const [theme, setTheme] = useState(initial);
  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    document.cookie = `mg_theme=${next}; path=/; max-age=31536000; samesite=lax`;
  };
  return (
    <button type="button" onClick={toggle} className={buttonClass("ghost", "sm", "w-8 px-0")} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}>
      {theme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
    </button>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={buttonClass("secondary", "sm")}
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}

export function SubmitButton({ children, variant = "primary", size = "md", className }: { children: ReactNode; variant?: "primary" | "secondary" | "danger" | "ghost"; size?: "sm" | "md" | "lg"; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={buttonClass(variant, size, className)}>
      {pending ? "Working…" : children}
    </button>
  );
}

/** Tabs over pre-rendered code blocks. Arrow keys move between tabs (WAI-ARIA tabs pattern). */
export function CodeTabs({ tabs }: { tabs: { id: string; label: string; code: string }[] }) {
  const [active, setActive] = useState(tabs[0]?.id);
  const current = tabs.find((t) => t.id === active) ?? tabs[0];
  if (!current) return null;
  const move = (delta: number) => {
    const i = tabs.findIndex((t) => t.id === current.id);
    const next = tabs[(i + delta + tabs.length) % tabs.length]!;
    setActive(next.id);
    document.getElementById(`tab-${next.id}`)?.focus();
  };
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-bg">
      <div className="flex items-center justify-between border-b border-border px-2">
        <div role="tablist" aria-label="Language" className="flex">
          {tabs.map((t) => (
            <button
              key={t.id}
              id={`tab-${t.id}`}
              role="tab"
              type="button"
              aria-selected={t.id === current.id}
              aria-controls={`panel-${t.id}`}
              tabIndex={t.id === current.id ? 0 : -1}
              onClick={() => setActive(t.id)}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") move(1);
                if (e.key === "ArrowLeft") move(-1);
              }}
              className={`border-b-2 px-3 py-2.5 text-[13px] ${t.id === current.id ? "border-money font-medium text-fg" : "border-transparent text-muted hover:text-fg"}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <CopyButton text={current.code} />
      </div>
      <pre id={`panel-${current.id}`} role="tabpanel" aria-labelledby={`tab-${current.id}`} tabIndex={0} className="overflow-x-auto p-4 text-[13px] leading-relaxed">
        <code>{current.code}</code>
      </pre>
    </div>
  );
}
