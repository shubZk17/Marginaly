"use client";

import {
  Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis, ZAxis,
} from "recharts";

const axis = { stroke: "var(--muted)", fontSize: 12, tickLine: false, axisLine: false } as const;
const usd = (v: number) => (v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : v >= 10 ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`);

const tooltipStyle = {
  background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 13, color: "var(--fg)",
} as const;

export interface SpendPoint {
  day: string;
  /** USD, for plotting only. */
  cost: number;
  label: string;
}

/** Daily spend. `summary` is the text alternative announced to screen readers. */
export function SpendChart({ data, summary, height = 240 }: { data: SpendPoint[]; summary: string; height?: number }) {
  return (
    <figure>
      <figcaption className="sr-only">{summary}</figcaption>
      <div style={{ height }} aria-hidden="true">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <defs>
              <linearGradient id="spendFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--money)" stopOpacity={0.35} />
                <stop offset="100%" stopColor="var(--money)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="label" {...axis} minTickGap={28} />
            <YAxis {...axis} width={52} tickFormatter={usd} />
            <Tooltip contentStyle={tooltipStyle} formatter={(v) => [usd(Number(v)), "Spend"]} cursor={{ stroke: "var(--muted)" }} />
            <Area type="monotone" dataKey="cost" stroke="var(--money)" strokeWidth={2} fill="url(#spendFill)" isAnimationActive={false} />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </figure>
  );
}

export interface ScatterPoint {
  id: string;
  cost: number;
  revenue: number;
}

/**
 * Cost vs revenue per customer. Loss-makers (above the break-even diagonal) are drawn as
 * triangles and profitable customers as circles, so the split does not rely on colour.
 */
export function MarginScatter({ profitable, lossMaking, summary }: { profitable: ScatterPoint[]; lossMaking: ScatterPoint[]; summary: string }) {
  const max = Math.max(1, ...[...profitable, ...lossMaking].flatMap((p) => [p.cost, p.revenue]));
  return (
    <figure>
      <figcaption className="sr-only">{summary}</figcaption>
      <div style={{ height: 300 }} aria-hidden="true">
        <ResponsiveContainer width="100%" height="100%">
          <ScatterChart margin={{ top: 8, right: 16, bottom: 24, left: 8 }}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
            <XAxis type="number" dataKey="revenue" name="Revenue" {...axis} tickFormatter={usd} domain={[0, max]}
              label={{ value: "Revenue (month)", position: "insideBottom", offset: -12, fill: "var(--muted)", fontSize: 12 }} />
            <YAxis type="number" dataKey="cost" name="LLM cost" {...axis} width={56} tickFormatter={usd} domain={[0, max]}
              label={{ value: "LLM cost", angle: -90, position: "insideLeft", fill: "var(--muted)", fontSize: 12 }} />
            <ZAxis range={[60, 60]} />
            <ReferenceLine segment={[{ x: 0, y: 0 }, { x: max, y: max }]} stroke="var(--warn)" strokeDasharray="6 4"
              label={{ value: "break-even", fill: "var(--warn)", fontSize: 12, position: "insideTopLeft" }} />
            <Tooltip
              contentStyle={tooltipStyle}
              cursor={{ strokeDasharray: "3 3" }}
              formatter={(v, name) => [usd(Number(v)), String(name)]}
              labelFormatter={(_, payload) => (payload?.[0]?.payload as ScatterPoint | undefined)?.id ?? ""}
            />
            <Scatter name="Profitable" data={profitable} fill="var(--money)" shape="circle" isAnimationActive={false} />
            <Scatter name="Loss-making" data={lossMaking} fill="var(--danger)" shape="triangle" isAnimationActive={false} />
          </ScatterChart>
        </ResponsiveContainer>
      </div>
      <ul className="mt-2 flex gap-5 px-1 text-xs text-muted">
        <li>● Profitable ({profitable.length})</li>
        <li>▲ Loss-making ({lossMaking.length})</li>
        <li>┄ Break-even line</li>
      </ul>
    </figure>
  );
}
