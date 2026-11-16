import { rows, sql, type Tx } from "./db/client";
import type { InsertedEvent, RollupDelta } from "./rollup";

/** A priced event ready to be stored. */
export interface EventRow {
  eventId: string;
  ts: Date;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  costMicro: bigint | null;
  latencyMs: number | null;
  status: string;
  userId: string | null;
  orgId: string | null;
  feature: string | null;
  tags: Record<string, unknown>;
}

export type StoredEvent = InsertedEvent & { eventId: string };

/**
 * Storage boundary for raw events and their rollups. The Postgres implementation below is
 * the only one in v0.1; a ClickHouse-backed store can replace it by implementing this
 * interface (dashboards only ever read rollups, never raw events).
 */
export interface EventStore {
  /** Append events idempotently. Returns ONLY the rows that were actually inserted. */
  insertEvents(tx: Tx, workspaceId: string, projectId: string, events: readonly EventRow[]): Promise<StoredEvent[]>;
  /** Add deltas to a rollup table (upsert-add). */
  addRollups(tx: Tx, table: "hourly" | "daily", deltas: readonly RollupDelta[]): Promise<void>;
}

export const postgresEventStore: EventStore = {
  async insertEvents(tx, workspaceId, projectId, events) {
    if (!events.length) return [];
    const payload = JSON.stringify(
      events.map((e) => ({
        event_id: e.eventId, ts: e.ts.toISOString(), provider: e.provider, model: e.model, tokens_in: e.tokensIn,
        tokens_out: e.tokensOut, tokens_cached: e.tokensCached, cost_micro: e.costMicro?.toString() ?? null,
        priced: e.costMicro !== null, latency_ms: e.latencyMs, status: e.status, user_id: e.userId, org_id: e.orgId,
        feature: e.feature, tags: e.tags,
      })),
    );
    const inserted = await rows<{
      event_id: string; ts: Date; provider: string; model: string; tokens_in: number; tokens_out: number;
      tokens_cached: number; cost_micro: bigint | null; status: string; user_id: string | null; org_id: string | null;
      feature: string | null;
    }>(
      tx,
      sql`insert into usage_events
            (workspace_id, project_id, event_id, ts, provider, model, tokens_in, tokens_out, tokens_cached,
             cost_micro, priced, latency_ms, status, user_id, org_id, feature, tags)
          select ${workspaceId}::uuid, ${projectId}::uuid, x.event_id, x.ts, x.provider, x.model, x.tokens_in, x.tokens_out,
                 x.tokens_cached, x.cost_micro, x.priced, x.latency_ms, x.status, x.user_id, x.org_id, x.feature, x.tags
            from jsonb_to_recordset(${payload}::jsonb) as x(
                 event_id uuid, ts timestamptz, provider text, model text, tokens_in int, tokens_out int, tokens_cached int,
                 cost_micro bigint, priced boolean, latency_ms int, status text, user_id text, org_id text, feature text, tags jsonb)
          on conflict (project_id, event_id, ts) do nothing
          returning event_id, ts, provider, model, tokens_in, tokens_out, tokens_cached, cost_micro, status, user_id, org_id, feature`,
    );
    return inserted.map((r) => ({
      eventId: r.event_id, workspaceId, projectId, ts: r.ts, provider: r.provider, model: r.model, tokensIn: r.tokens_in,
      tokensOut: r.tokens_out, tokensCached: r.tokens_cached, costMicro: r.cost_micro, status: r.status, userId: r.user_id,
      orgId: r.org_id, feature: r.feature,
    }));
  },

  async addRollups(tx, table, deltas) {
    if (!deltas.length) return;
    const payload = JSON.stringify(
      deltas.map((d) => ({
        workspace_id: d.workspaceId, project_id: d.projectId, dimension: d.dimension, dimension_value: d.dimensionValue,
        bucket: d.bucket.toISOString(), cost_micro: d.costMicro.toString(), tokens_in: d.tokensIn.toString(),
        tokens_out: d.tokensOut.toString(), tokens_cached: d.tokensCached.toString(), requests: d.requests.toString(),
        errors: d.errors.toString(), unpriced_requests: d.unpricedRequests.toString(),
      })),
    );
    const target = table === "hourly" ? sql`rollup_hourly` : sql`rollup_daily`;
    // `order by` keeps lock acquisition order identical across concurrent batches (no deadlocks).
    await tx.execute(sql`
      insert into ${target} as r
        (workspace_id, project_id, dimension, dimension_value, bucket, cost_micro, tokens_in, tokens_out, tokens_cached,
         requests, errors, unpriced_requests)
      select x.workspace_id, x.project_id, x.dimension, x.dimension_value, x.bucket, x.cost_micro, x.tokens_in, x.tokens_out,
             x.tokens_cached, x.requests, x.errors, x.unpriced_requests
        from jsonb_to_recordset(${payload}::jsonb) as x(
             workspace_id uuid, project_id uuid, dimension text, dimension_value text, bucket timestamptz, cost_micro bigint,
             tokens_in bigint, tokens_out bigint, tokens_cached bigint, requests bigint, errors bigint, unpriced_requests bigint)
       order by x.project_id, x.dimension, x.dimension_value, x.bucket
      on conflict (project_id, dimension, dimension_value, bucket) do update set
        cost_micro = r.cost_micro + excluded.cost_micro,
        tokens_in = r.tokens_in + excluded.tokens_in,
        tokens_out = r.tokens_out + excluded.tokens_out,
        tokens_cached = r.tokens_cached + excluded.tokens_cached,
        requests = r.requests + excluded.requests,
        errors = r.errors + excluded.errors,
        unpriced_requests = r.unpriced_requests + excluded.unpriced_requests`);
  },
};
