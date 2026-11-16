/**
 * Money is always an integer number of micro-USD held in a bigint.
 * 1 USD = 1,000,000 micro-USD. Nothing in this file touches a float.
 */
export type Micro = bigint;

export const MICRO_PER_USD = 1_000_000n;

/** (a * b) / d rounded half-up. All operands non-negative. */
export function mulDivRound(a: bigint, b: bigint, d: bigint): bigint {
  if (d <= 0n) throw new RangeError("divisor must be positive");
  return (a * b + d / 2n) / d;
}

/** Parse a decimal USD string ("12.50", "$1,200", "0.000001") into micro-USD. */
export function usdToMicro(input: string): Micro {
  const s = input.trim().replace(/^\$/, "").replace(/,/g, "");
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new RangeError(`not a USD amount: ${JSON.stringify(input)}`);
  const whole = BigInt(m[2]!);
  const fracRaw = m[3] ?? "";
  let frac = BigInt((fracRaw + "000000").slice(0, 6));
  // Round half-up on the 7th decimal.
  if (fracRaw.length > 6 && fracRaw.charCodeAt(6) >= 53) frac += 1n;
  const value = whole * MICRO_PER_USD + frac;
  return m[1] ? -value : value;
}

/** Exact decimal string with `decimals` places (0-6), rounded half-up. */
export function microToUsdString(micro: Micro, decimals = 2): string {
  if (decimals < 0 || decimals > 6) throw new RangeError("decimals must be 0..6");
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const unit = 10n ** BigInt(6 - decimals);
  const scaled = (abs + unit / 2n) / unit;
  const base = 10n ** BigInt(decimals);
  const whole = (scaled / base).toString();
  const frac = decimals ? "." + (scaled % base).toString().padStart(decimals, "0") : "";
  return (neg && scaled !== 0n ? "-" : "") + whole + frac;
}

/** "$1,234.56". Amounts under one cent keep 4 decimals so they don't read as $0.00. */
export function formatUsd(micro: Micro | null | undefined, decimals?: number): string {
  if (micro === null || micro === undefined) return "—";
  const abs = micro < 0n ? -micro : micro;
  const d = decimals ?? (abs !== 0n && abs < 10_000n ? 4 : 2);
  const s = microToUsdString(micro, d);
  const neg = s.startsWith("-");
  const [whole, frac] = (neg ? s.slice(1) : s).split(".");
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${grouped}${frac ? "." + frac : ""}`;
}

/** Display-only conversion for chart axes. Never feed the result back into money math. */
export function microToChartNumber(micro: Micro): number {
  return Number(micro) / 1_000_000;
}

/** Margin in basis points: (revenue - cost) / revenue. Null when revenue is zero. */
export function marginBps(revenue: Micro, cost: Micro): number | null {
  if (revenue <= 0n) return null;
  return Number(((revenue - cost) * 10_000n) / revenue);
}

export function sumMicro(values: Iterable<Micro | null | undefined>): Micro {
  let t = 0n;
  for (const v of values) if (v !== null && v !== undefined) t += v;
  return t;
}
