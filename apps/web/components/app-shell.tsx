"use client";

import { Cable, CircleDollarSign, Gauge, LayoutDashboard, Puzzle, Settings, ShieldAlert, Users } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useTransition } from "react";
import { cx } from "@/lib/format";

const NAV = [
  { href: "/app/overview", label: "Overview", icon: LayoutDashboard },
  { href: "/app/users", label: "Users", icon: Users },
  { href: "/app/features", label: "Features", icon: Puzzle },
  { href: "/app/budgets", label: "Budgets", icon: ShieldAlert },
  { href: "/app/margins", label: "Margins", icon: CircleDollarSign },
  { href: "/app/connections", label: "Connections", icon: Cable },
  { href: "/app/settings", label: "Settings", icon: Settings },
];

export function SidebarNav() {
  const pathname = usePathname();
  const range = useSearchParams().get("range");
  return (
    <nav aria-label="Product" className="flex gap-1 overflow-x-auto px-3 py-2 md:flex-col md:overflow-visible md:px-3 md:py-4">
      {NAV.map((item) => {
        const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
        return (
          <Link
            key={item.href}
            href={range ? `${item.href}?range=${range}` : item.href}
            aria-current={active ? "page" : undefined}
            className={cx(
              "flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors",
              active ? "bg-surface-2 font-medium text-fg" : "text-muted hover:bg-surface-2/60 hover:text-fg",
            )}
          >
            <item.icon size={16} aria-hidden="true" className={active ? "text-money" : undefined} />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function RangePicker({ options }: { options: { key: string; label: string }[] }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const current = params.get("range") ?? "30d";
  return (
    <div role="group" aria-label="Date range" className="flex rounded-md border border-border p-0.5 text-[13px]">
      {options.map((o) => {
        const next = new URLSearchParams(params);
        next.set("range", o.key);
        return (
          <Link key={o.key} href={`${pathname}?${next}`} aria-current={current === o.key ? "true" : undefined}
            className={cx("whitespace-nowrap rounded px-2.5 py-1", current === o.key ? "bg-surface-2 font-medium text-fg" : "text-muted hover:text-fg")}>
            {o.label}
          </Link>
        );
      })}
    </div>
  );
}

/** A <select> that runs a server action on change (project / workspace switchers). */
export function ActionSelect({
  label, value, options, action, icon,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  action: (value: string) => Promise<void>;
  icon?: "gauge";
}) {
  const [pending, start] = useTransition();
  return (
    <label className="flex items-center gap-2 text-[13px]">
      <span className="sr-only">{label}</span>
      {icon === "gauge" ? <Gauge size={15} className="text-muted" aria-hidden="true" /> : null}
      <select
        value={value}
        disabled={pending}
        onChange={(e) => start(() => action(e.target.value))}
        className="h-8 max-w-[180px] rounded-md border border-border bg-surface px-2 pr-7 text-[13px] text-fg disabled:opacity-60"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </label>
  );
}
