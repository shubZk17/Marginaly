import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rows, sql } from "@marginly/shared/db/client";
import type { IngestJob } from "@marginly/shared/queue";
import { processBatch } from "../src/pipeline";
import { repriceUnpriced } from "../src/jobs/maintenance";
import { createTenant, makeEvent, resetCaches, rollupTotal, testEnv, type Tenant, type TestEnv } from "../../../scripts/test-helpers";

let env: TestEnv;
let tenant: Tenant;

const job = (t: Tenant, events: IngestJob["events"]): IngestJob => ({
  workspaceId: t.workspaceId, projectId: t.projectId, receivedAt: Date.now(), events,
});

beforeAll(() => {
  env = testEnv();
});
afterAll(() => env.close());
beforeEach(async () => {
  await resetCaches(env.redis);
  tenant = await createTenant(env.system);
});

describe("ingest pipeline", () => {
  it("prices, stores and rolls up a batch", async () => {
    // gpt-4o-mini seed price: $0.15 in / $0.60 out per 1M tokens.
    // 1000 in + 500 out = 150 + 300 = 450 micro-USD per event.
    const events = [makeEvent(), makeEvent({ user_id: "user_2", feature: "search" }), makeEvent({ status: "error" })];
    const res = await processBatch(env.ctx, job(tenant, events));
    expect(res).toEqual({ received: 3, inserted: 3, duplicates: 0, unpriced: 0 });

    const total = await rollupTotal(env.system, tenant.projectId);
    expect(total.cost).toBe(1350n);
    expect(total.requests).toBe(3n);
    expect(total.tokens_in).toBe(3000n);
    expect((await rollupTotal(env.system, tenant.projectId, "rollup_hourly")).cost).toBe(1350n);

    const byUser = await rows<{ dimension_value: string; cost_micro: bigint; errors: bigint }>(
      env.system.db,
      sql`select dimension_value, cost_micro, errors from rollup_daily where project_id = ${tenant.projectId} and dimension = 'user' order by 1`,
    );
    expect(byUser).toEqual([
      { dimension_value: "user_1", cost_micro: 900n, errors: 1n },
      { dimension_value: "user_2", cost_micro: 450n, errors: 0n },
    ]);

    const [project] = await rows<{ first_event_at: Date | null }>(env.system.db, sql`select first_event_at from projects where id = ${tenant.projectId}`);
    expect(project?.first_event_at).toBeInstanceOf(Date);
    const entities = await rows<{ external_id: string }>(env.system.db, sql`select external_id from entities where project_id = ${tenant.projectId} order by 1`);
    expect(entities.map((e) => e.external_id)).toEqual(["user_1", "user_2"]);
  });

  it("is idempotent: replaying the same batch N times leaves totals unchanged", async () => {
    const events = Array.from({ length: 50 }, (_, i) => makeEvent({ user_id: `user_${i % 5}`, tokens_in: 1000 + i }));
    const first = await processBatch(env.ctx, job(tenant, events));
    expect(first.inserted).toBe(50);
    const before = await rollupTotal(env.system, tenant.projectId);

    for (let i = 0; i < 5; i++) {
      const replay = await processBatch(env.ctx, job(tenant, events));
      expect(replay).toMatchObject({ inserted: 0, duplicates: 50 });
    }
    // A partial overlap only adds the new rows.
    const extra = makeEvent({ user_id: "user_0" });
    expect(await processBatch(env.ctx, job(tenant, [...events.slice(0, 10), extra]))).toMatchObject({ inserted: 1, duplicates: 10 });

    const after = await rollupTotal(env.system, tenant.projectId);
    expect(after.requests).toBe(before.requests + 1n);
    expect(after.cost).toBe(before.cost + 450n);
    const [count] = await rows<{ n: bigint }>(env.system.db, sql`select count(*) as n from usage_events where project_id = ${tenant.projectId}`);
    expect(count?.n).toBe(51n);
  });

  it("is order independent: concurrent, shuffled batches converge on the same totals", async () => {
    const events = Array.from({ length: 200 }, (_, i) => makeEvent({ user_id: `user_${i % 7}`, feature: `f${i % 3}`, tokens_out: 100 + i }));
    const expectedCost = events.reduce((sum, e) => sum + BigInt(Math.round((e.tokens_in * 150_000 + e.tokens_out * 600_000) / 1_000_000)), 0n);
    const shuffled = [...events].sort(() => Math.random() - 0.5);
    const batches = Array.from({ length: 10 }, (_, i) => shuffled.slice(i * 20, i * 20 + 20));
    // Every batch is delivered twice, all at once (at-least-once delivery, no ordering).
    await Promise.all([...batches, ...batches].map((b) => processBatch(env.ctx, job(tenant, b))));

    const total = await rollupTotal(env.system, tenant.projectId);
    expect(total.requests).toBe(200n);
    expect(total.cost).toBe(expectedCost);
    // Rollups equal a fresh aggregation of the raw events.
    const [raw] = await rows<{ cost: bigint; n: bigint }>(
      env.system.db,
      sql`select sum(cost_micro)::bigint as cost, count(*) as n from usage_events where project_id = ${tenant.projectId}`,
    );
    expect(raw).toEqual({ cost: expectedCost, n: 200n });
  });

  it("stores unknown models as unpriced (NULL cost), never $0, and raises an alert", async () => {
    const res = await processBatch(env.ctx, job(tenant, [makeEvent({ model: "mystery-model-9" }), makeEvent()]));
    expect(res.unpriced).toBe(1);
    const stored = await rows<{ model: string; cost_micro: bigint | null; priced: boolean }>(
      env.system.db,
      sql`select model, cost_micro, priced from usage_events where project_id = ${tenant.projectId} order by model`,
    );
    expect(stored).toEqual([
      { model: "gpt-4o-mini", cost_micro: 450n, priced: true },
      { model: "mystery-model-9", cost_micro: null, priced: false },
    ]);
    const total = await rollupTotal(env.system, tenant.projectId);
    expect(total).toMatchObject({ cost: 450n, requests: 2n, unpriced: 1n });

    const alerts = await rows<{ kind: string; status: string }>(
      env.system.db,
      sql`select a.kind, o.status from alerts a join alert_outbox o on o.alert_id = a.id where a.workspace_id = ${tenant.workspaceId}`,
    );
    expect(alerts).toEqual([{ kind: "unpriced_model", status: "pending" }]);
  });

  it("backfills cost when a price is added later, exactly once", async () => {
    const model = `backfill-model-${Date.now()}`;
    await processBatch(env.ctx, job(tenant, [makeEvent({ model, tokens_in: 2_000_000, tokens_out: 1_000_000 })]));
    expect((await rollupTotal(env.system, tenant.projectId)).cost).toBe(0n);

    await env.system.db.execute(sql`insert into price_table (provider, model, input_micro_per_mtok, output_micro_per_mtok, cached_micro_per_mtok)
                                    values ('openai', ${model}, 1000000, 2000000, 100000)`);
    expect((await repriceUnpriced(env.ctx)).repriced).toBe(1);
    expect((await repriceUnpriced(env.ctx)).repriced).toBe(0);

    // 2M in x $1 + 1M out x $2 = $4.00
    const total = await rollupTotal(env.system, tenant.projectId);
    expect(total).toMatchObject({ cost: 4_000_000n, unpriced: 0n, requests: 1n });
    expect((await rollupTotal(env.system, tenant.projectId, "rollup_hourly")).cost).toBe(4_000_000n);
  });

  it("prices each event at the rate effective at its own timestamp", async () => {
    const model = `repriced-model-${Date.now()}`;
    const now = Date.now();
    await env.system.db.execute(sql`
      insert into price_table (provider, model, input_micro_per_mtok, output_micro_per_mtok, cached_micro_per_mtok, effective_from) values
        ('openai', ${model}, 1000000, 1000000, 1000000, '2020-01-01'),
        ('openai', ${model}, 3000000, 3000000, 3000000, ${new Date(now - 3_600_000).toISOString()}::timestamptz)`);
    await processBatch(env.ctx, job(tenant, [
      makeEvent({ model, ts: now - 2 * 3_600_000, tokens_in: 1_000_000, tokens_out: 0 }),
      makeEvent({ model, ts: now, tokens_in: 1_000_000, tokens_out: 0 }),
    ]));
    const costs = await rows<{ cost_micro: bigint }>(env.system.db, sql`select cost_micro from usage_events where project_id = ${tenant.projectId} order by ts`);
    expect(costs.map((c) => c.cost_micro)).toEqual([1_000_000n, 3_000_000n]);
  });
});
