/**
 * UI primitives in the shadcn/ui style (small, copy-in, Tailwind-only components). They sit on
 * native elements (<button>, <select>, <details>, <table>) so keyboard and screen-reader
 * behaviour comes from the platform rather than from a headless library.
 */
import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { cx } from "@/lib/format";

type Variant = "primary" | "secondary" | "ghost" | "danger";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-money text-money-fg hover:opacity-90 font-medium",
  secondary: "bg-surface-2 text-fg border border-border hover:border-muted",
  ghost: "text-muted hover:text-fg hover:bg-surface-2",
  danger: "bg-danger-soft text-danger border border-danger/30 hover:border-danger",
};
const SIZES = { sm: "h-8 px-3 text-[13px]", md: "h-9 px-4 text-sm", lg: "h-11 px-6 text-[15px]" };

export function buttonClass(variant: Variant = "secondary", size: keyof typeof SIZES = "md", extra?: string): string {
  return cx(
    "inline-flex items-center justify-center gap-2 rounded-md transition-colors whitespace-nowrap disabled:opacity-50 disabled:pointer-events-none",
    VARIANTS[variant], SIZES[size], extra,
  );
}

export function Button({ variant, size, className, ...props }: ComponentProps<"button"> & { variant?: Variant; size?: keyof typeof SIZES }) {
  return <button {...props} className={buttonClass(variant, size, className)} />;
}

export function LinkButton({ variant, size, className, ...props }: ComponentProps<typeof Link> & { variant?: Variant; size?: keyof typeof SIZES }) {
  return <Link {...props} className={buttonClass(variant, size, className)} />;
}

export function Card({ className, ...props }: ComponentProps<"section">) {
  return <section {...props} className={cx("rounded-lg border border-border bg-surface", className)} />;
}

export function CardHeader({ title, description, action }: { title: ReactNode; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        {description ? <p className="mt-0.5 text-[13px] text-muted">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "money" | "warn" | "danger" }) {
  return (
    <Card className="p-5">
      <p className="text-[13px] text-muted">{label}</p>
      <p className={cx("num mt-2 text-2xl font-semibold tracking-tight", tone === "money" && "text-money", tone === "warn" && "text-warn", tone === "danger" && "text-danger")}>
        {value}
      </p>
      {hint ? <p className="num mt-1 text-[13px] text-muted">{hint}</p> : null}
    </Card>
  );
}

type Tone = "neutral" | "money" | "warn" | "danger" | "info";
const TONES: Record<Tone, string> = {
  neutral: "bg-surface-2 text-muted border-border",
  money: "bg-money-soft text-money border-money/30",
  warn: "bg-warn-soft text-warn border-warn/30",
  danger: "bg-danger-soft text-danger border-danger/30",
  info: "bg-surface-2 text-info border-border",
};

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={cx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium", TONES[tone])}>{children}</span>;
}

const fieldClass =
  "h-9 w-full rounded-md border border-border bg-bg px-3 text-sm text-fg placeholder:text-muted/70 focus-visible:outline-2 focus-visible:outline-offset-0";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input {...props} className={cx(fieldClass, className)} />;
}

export function Select({ className, ...props }: ComponentProps<"select">) {
  return <select {...props} className={cx(fieldClass, "pr-8", className)} />;
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-[13px] font-medium">{label}</label>
      {children}
      {hint ? <p className="text-xs text-muted">{hint}</p> : null}
    </div>
  );
}

export function Table({ children, caption }: { children: ReactNode; caption: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] text-left text-sm">
        <caption className="sr-only">{caption}</caption>
        {children}
      </table>
    </div>
  );
}

export function Th({ children, right, className }: { children?: ReactNode; right?: boolean; className?: string }) {
  return (
    <th scope="col" className={cx("border-b border-border px-5 py-2.5 text-xs font-medium uppercase tracking-wide text-muted", right && "text-right", className)}>
      {children}
    </th>
  );
}

export function Td({ children, right, className }: { children?: ReactNode; right?: boolean; className?: string }) {
  return <td className={cx("border-b border-border/60 px-5 py-3 align-middle", right && "num text-right", className)}>{children}</td>;
}

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description ? <p className="mt-1 max-w-2xl text-sm text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** Empty states always show what the page will look like (sample data) and the next action. */
export function EmptyState({ title, body, action, sample }: { title: string; body: ReactNode; action?: ReactNode; sample?: ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <div className="px-6 py-8 text-center">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="mx-auto mt-1 max-w-md text-sm text-muted">{body}</p>
        {action ? <div className="mt-4 flex justify-center gap-2">{action}</div> : null}
      </div>
      {sample ? (
        <div className="border-t border-border bg-bg/40 px-5 py-4" aria-label="Sample data preview">
          <p className="mb-3 text-xs font-medium uppercase tracking-wide text-muted">Sample data: what you will see here</p>
          <div className="pointer-events-none opacity-70">{sample}</div>
        </div>
      ) : null}
    </Card>
  );
}

export function Banner({ tone = "warn", icon, children, action }: { tone?: "warn" | "info" | "danger" | "money"; icon?: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <div role="status" className={cx("mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm", TONES[tone])}>
      <div className="flex items-center gap-2.5">
        {icon}
        <div className="text-fg">{children}</div>
      </div>
      {action}
    </div>
  );
}

/**
 * Horizontal bars for "top N" lists. Each row carries its label and value as text, so the
 * ranking never depends on colour or bar length alone.
 */
export function BarList({ items, emptyLabel }: { items: { label: ReactNode; value: string; fraction: number; sub?: string }[]; emptyLabel: string }) {
  if (!items.length) return <p className="px-5 py-6 text-sm text-muted">{emptyLabel}</p>;
  return (
    <ol className="space-y-3 px-5 py-4">
      {items.map((item, i) => (
        <li key={i}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate">{item.label}</span>
            <span className="num shrink-0 font-medium">
              {item.value}
              {item.sub ? <span className="ml-2 font-normal text-muted">{item.sub}</span> : null}
            </span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
            <div className="h-full rounded-full bg-money" style={{ width: `${Math.max(2, Math.min(100, item.fraction * 100))}%` }} />
          </div>
        </li>
      ))}
    </ol>
  );
}

export function FormError({ message }: { message?: string | null }) {
  if (!message) return null;
  return <p role="alert" className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">{message}</p>;
}

export function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[13px]">{children}</code>;
}
