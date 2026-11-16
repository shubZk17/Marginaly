export function formatInt(n: bigint | number): string {
  return n.toLocaleString("en-US");
}

export function formatCompact(n: bigint | number): string {
  return Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(Number(n));
}

export function relativeTime(d: Date | null | undefined, now: Date = new Date()): string {
  if (!d) return "never";
  const s = Math.round((now.getTime() - d.getTime()) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** For daily-rollup buckets (UTC midnight): "today", "yesterday" or a short date. */
export function lastActiveDay(bucket: Date | null | undefined, now: Date = new Date()): string {
  if (!bucket) return "never";
  const days = Math.floor((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - bucket.getTime()) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : shortDate(bucket);
}

export function shortDate(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d.length === 10 ? `${d}T00:00:00Z` : d) : d;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** Percentage of part in whole with one decimal, from bigints. "—" when whole is zero. */
export function share(part: bigint, whole: bigint): string {
  if (whole <= 0n) return "—";
  return `${(Number((part * 1000n) / whole) / 10).toFixed(1)}%`;
}

export function bpsToPct(bps: number | null): string {
  return bps === null ? "—" : `${(bps / 100).toFixed(1)}%`;
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}
