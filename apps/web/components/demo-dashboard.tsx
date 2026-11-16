"use client";

import { ShieldAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { SpendChart, type SpendPoint } from "./charts";
import { AnimatedMoney } from "./client";

// Deterministic sample data (mulberry32), so server and client render the same numbers.
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface DemoUser {
  id: string;
  plan: "Free" | "Pro" | "Team";
  revenueCents: number;
  /** Spend in cents per day, 30 days. */
  daily: number[];
}

const PLAN_PRICE = { Free: 0, Pro: 2900, Team: 9900 } as const;

function buildUsers(): DemoUser[] {
  const r = rng(42);
  const names = ["ada", "linus", "grace", "alan", "margaret", "dennis", "barbara", "ken", "radia", "tim", "hedy", "edsger"];
  return names.map((name, i) => {
    const plan = (i % 5 === 0 ? "Team" : i % 3 === 0 ? "Free" : "Pro") as DemoUser["plan"];
    const heavy = i === 3 ? 26 : i === 7 ? 9 : 1; // two users who cost far more than they pay
    const base = (40 + r() * 160) * heavy;
    const daily = Array.from({ length: 30 }, (_, d) => Math.round(base * (0.5 + r()) * (i === 3 && d > 22 ? 2.4 : 1)));
    return { id: `${name}@example.com`, plan, revenueCents: PLAN_PRICE[plan], daily };
  });
}

const USERS = buildUsers();
const fmt = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Marketing-page demo: real components, sample data, no signup. */
export function DemoDashboard() {
  const [days, setDays] = useState<7 | 30>(30);
  const [capDollars, setCapDollars] = useState(40);

  const view = useMemo(() => {
    const perUser = USERS.map((u) => {
      const window = u.daily.slice(-days);
      const cost = window.reduce((a, b) => a + b, 0);
      const peakDay = Math.max(...window);
      return { ...u, cost, peakDay, margin: u.revenueCents - Math.round((cost * 30) / days) };
    }).sort((a, b) => b.cost - a.cost);
    const total = perUser.reduce((a, u) => a + u.cost, 0);
    const series: SpendPoint[] = Array.from({ length: days }, (_, i) => {
      const idx = 30 - days + i;
      const cents = USERS.reduce((a, u) => a + u.daily[idx]!, 0);
      return { day: String(idx), label: `Day ${idx + 1}`, cost: cents / 100 };
    });
    const capped = perUser.filter((u) => u.peakDay >= capDollars * 100);
    return { perUser, total, series, capped, lossMakers: perUser.filter((u) => u.margin < 0) };
  }, [days, capDollars]);

  const max = view.perUser[0]?.cost ?? 1;

  return (
    <div className="rounded-xl border border-border bg-surface shadow-2xl shadow-black/20">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
        <div className="flex items-center gap-2 text-sm">
          <span className="rounded bg-warn-soft px-2 py-0.5 text-xs font-medium text-warn">Sample data</span>
          <span className="text-muted">Interactive demo: nothing here is real</span>
        </div>
        <div role="group" aria-label="Date range" className="flex rounded-md border border-border p-0.5 text-[13px]">
          {([7, 30] as const).map((d) => (
            <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}
              className={`rounded px-3 py-1 ${days === d ? "bg-surface-2 font-medium text-fg" : "text-muted hover:text-fg"}`}>
              {d} days
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-px bg-border sm:grid-cols-3">
        <div className="bg-surface p-5">
          <p className="text-[13px] text-muted">LLM spend, last {days} days</p>
          <p className="mt-1 text-2xl font-semibold text-money"><AnimatedMoney cents={view.total} /></p>
        </div>
        <div className="bg-surface p-5">
          <p className="text-[13px] text-muted">Customers losing you money</p>
          <p className="num mt-1 text-2xl font-semibold text-danger">{view.lossMakers.length} <span className="text-sm font-normal text-muted">of {USERS.length}</span></p>
        </div>
        <div className="bg-surface p-5">
          <p className="text-[13px] text-muted">Top customer share of spend</p>
          <p className="num mt-1 text-2xl font-semibold">{((max / view.total) * 100).toFixed(0)}%</p>
        </div>
      </div>

      <div className="grid gap-px bg-border lg:grid-cols-5">
        <div className="bg-surface p-5 lg:col-span-3">
          <h3 className="mb-3 text-sm font-semibold">Daily spend</h3>
          <SpendChart data={view.series} height={220} summary={`Sample daily spend over ${days} days totalling ${fmt(view.total)}, with a spike in the final week from one customer.`} />
        </div>
        <div className="bg-surface p-5 lg:col-span-2">
          <h3 className="mb-3 text-sm font-semibold">Top customers by cost</h3>
          <ol className="space-y-2.5">
            {view.perUser.slice(0, 6).map((u) => (
              <li key={u.id}>
                <div className="flex items-baseline justify-between gap-2 text-[13px]">
                  <span className="truncate">{u.id} <span className="text-muted">· {u.plan}</span></span>
                  <span className="num shrink-0 font-medium">
                    {fmt(u.cost)}
                    {u.margin < 0 ? <span className="ml-2 text-danger">▼ loss</span> : null}
                  </span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
                  <div className={`h-full rounded-full ${u.margin < 0 ? "bg-danger" : "bg-money"}`} style={{ width: `${Math.max(2, (u.cost / max) * 100)}%` }} />
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>

      <div className="border-t border-border p-5">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <label htmlFor="demo-cap" className="flex items-center gap-2 text-sm font-medium">
            <ShieldAlert size={16} className="text-warn" aria-hidden="true" />
            Try a hard cap: stop any user at
            <span className="num rounded bg-surface-2 px-2 py-0.5 text-warn">${capDollars}</span>
            per day
          </label>
          <input id="demo-cap" type="range" min={5} max={150} step={5} value={capDollars} onChange={(e) => setCapDollars(Number(e.target.value))}
            className="h-2 w-56 cursor-pointer accent-[var(--warn)]" aria-valuetext={`$${capDollars} per day`} />
        </div>
        <p className="mt-3 text-sm text-muted" aria-live="polite">
          {view.capped.length === 0
            ? `No user reached $${capDollars} in a single day in the last ${days} days. Nobody would have been stopped.`
            : `This rule would have stopped ${view.capped.length} ${view.capped.length === 1 ? "user" : "users"} in the last ${days} days: ${view.capped.slice(0, 3).map((u) => u.id).join(", ")}${view.capped.length > 3 ? "…" : ""}.`}
        </p>
      </div>
    </div>
  );
}
