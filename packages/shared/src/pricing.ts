import { mulDivRound, type Micro } from "./money";

/** Rates are micro-USD per 1,000,000 tokens. */
export interface PriceRow {
  provider: string;
  model: string;
  inputMicroPerMtok: bigint;
  outputMicroPerMtok: bigint;
  cachedMicroPerMtok: bigint;
  effectiveFrom: Date;
}

export interface TokenUsage {
  /** Total input tokens, including cached ones. */
  tokensIn: number;
  tokensOut: number;
  /** Subset of tokensIn served from the provider's cache. */
  tokensCached: number;
}

const MTOK = 1_000_000n;

/**
 * Providers return dated snapshot ids ("gpt-4o-2024-08-06", "claude-haiku-4-5-20251001",
 * "gemini-2.5-pro-preview-05-06"). We price by the base id unless the exact id is listed.
 */
export function modelCandidates(model: string): string[] {
  const m = model.trim().toLowerCase().replace(/^models\//, "");
  const out = [m];
  const stripped = m
    .replace(/[-@](\d{4}-\d{2}-\d{2}|\d{8})$/, "")
    .replace(/-(latest|preview(-\d{2}-\d{2,4})?|exp(-\d{2}-?\d{2})?|\d{3})$/, "");
  if (stripped !== m && stripped.length > 0) out.push(stripped);
  return out;
}

export class PriceBook {
  private readonly byKey = new Map<string, PriceRow[]>();

  constructor(rows: Iterable<PriceRow>) {
    for (const r of rows) {
      const k = `${r.provider.toLowerCase()}/${r.model.toLowerCase()}`;
      const list = this.byKey.get(k);
      if (list) list.push(r);
      else this.byKey.set(k, [r]);
    }
    // Newest first, so the first row with effectiveFrom <= ts wins.
    for (const list of this.byKey.values()) list.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
  }

  /** The price row effective at `ts`, or null when the model is unknown at that time. */
  find(provider: string, model: string, ts: Date): PriceRow | null {
    const p = provider.toLowerCase();
    for (const candidate of modelCandidates(model)) {
      const list = this.byKey.get(`${p}/${candidate}`);
      if (!list) continue;
      for (const row of list) if (row.effectiveFrom.getTime() <= ts.getTime()) return row;
    }
    return null;
  }

  /** Cost in micro-USD, or null when unpriced. Never returns 0 for an unknown model. */
  cost(provider: string, model: string, ts: Date, usage: TokenUsage): Micro | null {
    const row = this.find(provider, model, ts);
    return row ? computeCostMicro(row, usage) : null;
  }
}

export function computeCostMicro(price: PriceRow, usage: TokenUsage): Micro {
  const cached = BigInt(Math.max(0, Math.min(usage.tokensCached, usage.tokensIn)));
  const uncached = BigInt(Math.max(0, usage.tokensIn)) - cached;
  const out = BigInt(Math.max(0, usage.tokensOut));
  // Sum numerators first so we round once per event, not once per component.
  const numerator =
    uncached * price.inputMicroPerMtok + cached * price.cachedMicroPerMtok + out * price.outputMicroPerMtok;
  return mulDivRound(numerator, 1n, MTOK);
}
