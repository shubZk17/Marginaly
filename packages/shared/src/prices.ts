import { rows, sql, type Database } from "./db/client";
import { PriceBook, type PriceRow } from "./pricing";

export async function loadPriceRows(database: Database): Promise<PriceRow[]> {
  const res = await rows<{
    provider: string; model: string; input_micro_per_mtok: bigint; output_micro_per_mtok: bigint;
    cached_micro_per_mtok: bigint; effective_from: Date;
  }>(database.db, sql`select provider, model, input_micro_per_mtok, output_micro_per_mtok, cached_micro_per_mtok, effective_from from price_table`);
  return res.map((r) => ({
    provider: r.provider, model: r.model, inputMicroPerMtok: r.input_micro_per_mtok,
    outputMicroPerMtok: r.output_micro_per_mtok, cachedMicroPerMtok: r.cached_micro_per_mtok, effectiveFrom: r.effective_from,
  }));
}

/** A price book that refreshes from Postgres at most every `ttlMs`, serving the stale copy if a refresh fails. */
export function cachedPriceBook(database: Database, ttlMs = 30_000) {
  let book: PriceBook | null = null;
  let rowsCache: PriceRow[] = [];
  let loadedAt = 0;
  const refresh = async () => {
    try {
      rowsCache = await loadPriceRows(database);
      book = new PriceBook(rowsCache);
      loadedAt = Date.now();
    } catch (err) {
      if (!book) throw err;
    }
  };
  return {
    async get(): Promise<PriceBook> {
      if (!book || Date.now() - loadedAt > ttlMs) await refresh();
      return book!;
    },
    /** Prices currently in force, keyed "provider/model", for the SDK budget-state snapshot. */
    async current(now: Date = new Date()): Promise<Record<string, [string, string, string]>> {
      const b = await this.get();
      const out: Record<string, [string, string, string]> = {};
      for (const r of rowsCache) {
        const active = b.find(r.provider, r.model, now);
        if (active) out[`${r.provider}/${r.model}`] = [
          active.inputMicroPerMtok.toString(), active.outputMicroPerMtok.toString(), active.cachedMicroPerMtok.toString(),
        ];
      }
      return out;
    },
    invalidate() {
      loadedAt = 0;
    },
  };
}

export type CachedPriceBook = ReturnType<typeof cachedPriceBook>;
