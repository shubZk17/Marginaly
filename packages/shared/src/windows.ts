import type { BudgetWindow } from "./schemas";

/** All budget windows are UTC: a day is a UTC day, a month is a UTC calendar month. */
export function windowStart(window: BudgetWindow, at: Date): Date {
  return window === "day"
    ? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
    : new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

/** Exclusive end of the window containing `at`. This is also the reset time of the budget. */
export function windowEnd(window: BudgetWindow, at: Date): Date {
  return window === "day"
    ? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1))
    : new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

/** Stable id for the window, used in Redis keys and alert dedupe keys: "2026-11-16" or "2026-11". */
export function windowKey(window: BudgetWindow, at: Date): string {
  const iso = windowStart(window, at).toISOString();
  return window === "day" ? iso.slice(0, 10) : iso.slice(0, 7);
}

const TTL_MARGIN_SECONDS = 2 * 86_400;

/** Counter TTL = time left in the window + a margin, so late events still land on a live key. */
export function windowTtlSeconds(window: BudgetWindow, at: Date): number {
  return Math.ceil((windowEnd(window, at).getTime() - at.getTime()) / 1000) + TTL_MARGIN_SECONDS;
}

export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

export function utcMonthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

export function daysInUtcMonth(at: Date): number {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
}

export function addDays(at: Date, days: number): Date {
  return new Date(at.getTime() + days * 86_400_000);
}
