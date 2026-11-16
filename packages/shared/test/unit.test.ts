import { describe, expect, it } from "vitest";
import {
  aggregateRollups, computeCostMicro, crossedThresholds, daysInUtcMonth, DIM_SEP, effectiveLimit, evaluateLoop, formatUsd,
  isBlocked, isHot, loopDetectorConfigSchema, marginBps, microToUsdString, modelCandidates, mulDivRound, PriceBook,
  reachedThresholds, subjectFor, subjectFromField, usageEventSchema, usdToMicro, uuidv7, windowEnd, windowKey, windowStart,
  windowTtlSeconds, type Budget, type InsertedEvent, type Override, type PriceRow,
} from "../src";
import { decryptSecret, encryptSecret, generateProjectKey, LocalKms, looksLikeProjectKey, newWrappedDek, sha256Hex, signWebhook, verifyWebhook } from "../src/crypto";
import { createGuardedLookup, isBlockedAddress, safePost, SsrfError, validateOutboundUrl } from "../src/ssrf";

describe("money", () => {
  it("parses USD strings into exact micro-USD", () => {
    expect(usdToMicro("1")).toBe(1_000_000n);
    expect(usdToMicro("$1,234.56")).toBe(1_234_560_000n);
    expect(usdToMicro("0.000001")).toBe(1n);
    expect(usdToMicro("0.1")).toBe(100_000n);
    expect(usdToMicro("0.0000005")).toBe(1n); // half-up on the 7th decimal
    expect(usdToMicro("0.0000004")).toBe(0n);
    expect(usdToMicro("-2.5")).toBe(-2_500_000n);
    expect(() => usdToMicro("abc")).toThrow(RangeError);
    expect(() => usdToMicro("1e3")).toThrow(RangeError);
  });

  it("never loses precision where floats would", () => {
    // 0.1 + 0.2 !== 0.3 in floating point; in micro-USD it is exact.
    expect(usdToMicro("0.1") + usdToMicro("0.2")).toBe(usdToMicro("0.3"));
    // Larger than Number.MAX_SAFE_INTEGER and still exact.
    const big = usdToMicro("999999999.999999") * 1_000n;
    expect(big).toBe(999_999_999_999_999_000n);
    expect(big > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it("formats with half-up rounding and tabular-friendly output", () => {
    expect(microToUsdString(1_234_565_000n, 2)).toBe("1234.57");
    expect(microToUsdString(1_234_564_999n, 2)).toBe("1234.56");
    expect(microToUsdString(999_999n, 2)).toBe("1.00");
    expect(microToUsdString(-1_500_000n, 2)).toBe("-1.50");
    expect(microToUsdString(-1n, 2)).toBe("0.00"); // no "-0.00"
    expect(microToUsdString(123n, 6)).toBe("0.000123");
    expect(formatUsd(1_234_567_890_000n)).toBe("$1,234,567.89");
    expect(formatUsd(450n)).toBe("$0.0005"); // sub-cent amounts are not shown as $0.00
    expect(formatUsd(0n)).toBe("$0.00");
    expect(formatUsd(null)).toBe("—");
    expect(formatUsd(-2_500_000n)).toBe("-$2.50");
  });

  it("mulDivRound and marginBps", () => {
    expect(mulDivRound(10n, 3n, 4n)).toBe(8n); // 7.5 -> 8
    expect(mulDivRound(10n, 1n, 4n)).toBe(3n); // 2.5 -> 3
    expect(() => mulDivRound(1n, 1n, 0n)).toThrow(RangeError);
    expect(marginBps(100_000_000n, 25_000_000n)).toBe(7500);
    expect(marginBps(29_000_000n, 58_000_000n)).toBe(-10000);
    expect(marginBps(0n, 5n)).toBeNull();
  });
});

describe("pricing engine", () => {
  const row = (model: string, input: bigint, output: bigint, cached: bigint, from = "2020-01-01"): PriceRow => ({
    provider: "openai", model, inputMicroPerMtok: input, outputMicroPerMtok: output, cachedMicroPerMtok: cached, effectiveFrom: new Date(from),
  });
  const book = new PriceBook([
    row("gpt-4o", 2_500_000n, 10_000_000n, 1_250_000n),
    row("gpt-4o", 5_000_000n, 15_000_000n, 2_500_000n, "2026-06-01T00:00:00Z"),
    row("gpt-4o-mini", 150_000n, 600_000n, 75_000n),
  ]);

  it("computes cost with cached tokens billed at the cached rate", () => {
    const price = row("m", 2_500_000n, 10_000_000n, 1_250_000n);
    // 800k uncached x 2.5 + 200k cached x 1.25 + 100k out x 10 = 2.0 + 0.25 + 1.0 = $3.25
    expect(computeCostMicro(price, { tokensIn: 1_000_000, tokensOut: 100_000, tokensCached: 200_000 })).toBe(3_250_000n);
    expect(computeCostMicro(price, { tokensIn: 0, tokensOut: 0, tokensCached: 0 })).toBe(0n);
    // cached can never exceed input
    expect(computeCostMicro(price, { tokensIn: 100, tokensOut: 0, tokensCached: 500 })).toBe(computeCostMicro(price, { tokensIn: 100, tokensOut: 0, tokensCached: 100 }));
  });

  it("rounds once per event (half-up), not per component", () => {
    const price = row("m", 150_000n, 600_000n, 75_000n);
    // 1 token in = 0.15 micro, 1 out = 0.6 micro: sum 0.75 -> 1. Rounding each part would give 0 + 1 = 1 too,
    // but 3 in + 0 out = 0.45 -> 0, and 4 in = 0.6 -> 1.
    expect(computeCostMicro(price, { tokensIn: 1, tokensOut: 1, tokensCached: 0 })).toBe(1n);
    expect(computeCostMicro(price, { tokensIn: 3, tokensOut: 0, tokensCached: 0 })).toBe(0n);
    expect(computeCostMicro(price, { tokensIn: 4, tokensOut: 0, tokensCached: 0 })).toBe(1n);
  });

  it("uses the price row effective at the event timestamp", () => {
    const usage = { tokensIn: 1_000_000, tokensOut: 0, tokensCached: 0 };
    expect(book.cost("openai", "gpt-4o", new Date("2026-05-31T23:59:59Z"), usage)).toBe(2_500_000n);
    expect(book.cost("openai", "gpt-4o", new Date("2026-06-01T00:00:00Z"), usage)).toBe(5_000_000n);
    expect(book.cost("openai", "gpt-4o", new Date("2019-01-01"), usage)).toBeNull(); // before any price existed
  });

  it("returns null (unpriced) for unknown models, never zero", () => {
    expect(book.cost("openai", "made-up-model", new Date(), { tokensIn: 10, tokensOut: 10, tokensCached: 0 })).toBeNull();
    expect(book.cost("anthropic", "gpt-4o", new Date(), { tokensIn: 10, tokensOut: 10, tokensCached: 0 })).toBeNull();
  });

  it("matches dated snapshot ids to their base model, preferring an exact match", () => {
    expect(modelCandidates("gpt-4o-2024-08-06")).toEqual(["gpt-4o-2024-08-06", "gpt-4o"]);
    expect(modelCandidates("claude-haiku-4-5-20251001")).toEqual(["claude-haiku-4-5-20251001", "claude-haiku-4-5"]);
    expect(modelCandidates("models/gemini-2.5-flash-preview-05-20")).toEqual(["gemini-2.5-flash-preview-05-20", "gemini-2.5-flash"]);
    expect(modelCandidates("gpt-4o-mini")).toEqual(["gpt-4o-mini"]);
    expect(book.find("OpenAI", "GPT-4o-mini-2024-07-18", new Date())?.model).toBe("gpt-4o-mini");
  });
});

describe("budget windows (UTC)", () => {
  const at = new Date("2026-02-28T23:59:59.999Z");
  it("day and month boundaries", () => {
    expect(windowStart("day", at).toISOString()).toBe("2026-02-28T00:00:00.000Z");
    expect(windowEnd("day", at).toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(windowStart("month", at).toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(windowEnd("month", at).toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(windowEnd("month", new Date("2026-12-15T10:00:00Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(windowKey("day", at)).toBe("2026-02-28");
    expect(windowKey("month", at)).toBe("2026-02");
    expect(daysInUtcMonth(new Date("2028-02-10T00:00:00Z"))).toBe(29);
  });
  it("an instant just after midnight UTC belongs to the next window", () => {
    expect(windowKey("day", new Date("2026-03-01T00:00:00.000Z"))).toBe("2026-03-01");
    expect(windowKey("month", new Date("2026-03-01T00:00:00.000Z"))).toBe("2026-03");
  });
  it("TTL = time left in the window + 2 days", () => {
    expect(windowTtlSeconds("day", new Date("2026-02-28T12:00:00Z"))).toBe(12 * 3600 + 2 * 86_400);
    expect(windowTtlSeconds("month", new Date("2026-02-28T00:00:00Z"))).toBe(86_400 + 2 * 86_400);
  });
});

describe("budget rules", () => {
  const budget = (over: Partial<Budget>): Budget => ({
    id: "b1", projectId: "p1", name: "b", scope: "user", scopeValue: null, window: "day", thresholdMicro: 10_000_000n, action: "hard", failMode: "open", ...over,
  });
  const tags = { userId: "u1", orgId: "o1", feature: "chat" };
  const noPlan = () => undefined;

  it("maps events to budget subjects by scope", () => {
    expect(subjectFor(budget({ scope: "project" }), tags, noPlan)).toEqual({ field: "_", dimension: "project", value: "" });
    expect(subjectFor(budget({ scope: "user" }), tags, noPlan)).toEqual({ field: "u1", dimension: "user", value: "u1" });
    expect(subjectFor(budget({ scope: "org" }), tags, noPlan)?.value).toBe("o1");
    expect(subjectFor(budget({ scope: "feature" }), tags, noPlan)?.value).toBe("chat");
    expect(subjectFor(budget({ scope: "user", scopeValue: "someone-else" }), tags, noPlan)).toBeNull();
    expect(subjectFor(budget({ scope: "user" }), { userId: null, orgId: null, feature: null }, noPlan)).toBeNull();
  });

  it("plan budgets apply per entity on that plan", () => {
    const b = budget({ scope: "plan", scopeValue: "plan-pro" });
    expect(subjectFor(b, tags, (kind, id) => (kind === "user" && id === "u1" ? "plan-pro" : undefined))).toEqual({ field: "u:u1", dimension: "user", value: "u1" });
    expect(subjectFor(b, tags, (kind) => (kind === "org" ? "plan-pro" : undefined))).toEqual({ field: "o:o1", dimension: "org", value: "o1" });
    expect(subjectFor(b, tags, () => "plan-free")).toBeNull();
    expect(subjectFromField(b, "o:o1")).toEqual({ field: "o:o1", dimension: "org", value: "o1" });
  });

  it("reports thresholds crossed exactly once", () => {
    const L = 10_000_000n;
    expect(crossedThresholds(0n, 4_999_999n, L)).toEqual([]);
    expect(crossedThresholds(4_999_999n, 5_000_000n, L)).toEqual([50]);
    expect(crossedThresholds(5_000_000n, 5_000_001n, L)).toEqual([]); // already past 50
    expect(crossedThresholds(0n, 12_000_000n, L)).toEqual([50, 80, 100]); // one big event crosses all
    expect(crossedThresholds(8_000_000n, 9_999_999n, L)).toEqual([]);
    expect(crossedThresholds(9_999_999n, 10_000_000n, L)).toEqual([100]);
    expect(reachedThresholds(8_500_000n, L)).toEqual([50, 80]);
    expect(isHot(5_000_000n, L)).toBe(true);
    expect(isHot(4_999_999n, L)).toBe(false);
  });

  it("applies overrides: allowlist, vip, temporary raise, expiry, block", () => {
    const now = new Date("2026-03-10T00:00:00Z");
    const b = budget({});
    const subject = { dimension: "user" as const, value: "u1" };
    const o = (over: Partial<Override>): Override => ({ id: "o", dimension: "user", value: "u1", kind: "allowlist", budgetId: null, raiseMicro: null, expiresAt: null, ...over });

    expect(effectiveLimit(b, subject, [], now)).toEqual({ limitMicro: 10_000_000n, exempt: false, action: "hard" });
    expect(effectiveLimit(b, subject, [o({ kind: "allowlist" })], now).exempt).toBe(true);
    expect(effectiveLimit(b, subject, [o({ kind: "vip" })], now).action).toBe("soft");
    expect(effectiveLimit(b, subject, [o({ kind: "raise", raiseMicro: 50_000_000n, expiresAt: new Date("2026-03-11") })], now).limitMicro).toBe(50_000_000n);
    // expired raise, other user's override, and an override pinned to a different budget are all ignored
    expect(effectiveLimit(b, subject, [o({ kind: "raise", raiseMicro: 50_000_000n, expiresAt: new Date("2026-03-09") })], now).limitMicro).toBe(10_000_000n);
    expect(effectiveLimit(b, subject, [o({ value: "u2" })], now).exempt).toBe(false);
    expect(effectiveLimit(b, subject, [o({ budgetId: "other" })], now).exempt).toBe(false);
    // a raise never lowers a limit
    expect(effectiveLimit(b, subject, [o({ kind: "raise", raiseMicro: 1n, expiresAt: null })], now).limitMicro).toBe(10_000_000n);

    expect(isBlocked(tags, [o({ kind: "block" })], now)?.kind).toBe("block");
    expect(isBlocked(tags, [o({ kind: "block", expiresAt: new Date("2026-03-09") })], now)).toBeNull();
    expect(isBlocked(tags, [o({ kind: "block", dimension: "feature", value: "chat" })], now)).not.toBeNull();
    expect(isBlocked(tags, [o({ kind: "vip" })], now)).toBeNull();
  });
});

describe("runaway-loop detector", () => {
  const cfg = loopDetectorConfigSchema.parse({ multiplier: 10, floorCostMicro: "1000000", floorRequests: 120 });
  const week = (costUsd: number, requests: number) => ({ costMicro: BigInt(Math.round(costUsd * 1e6)), requests });

  it("needs BOTH a multiple of the baseline AND the absolute floor", () => {
    // Baseline $100.80/week = $0.01/minute. $1.50 this minute = 150x and above the $1 floor.
    expect(evaluateLoop({ costMicro: 1_500_000n, requests: 5 }, week(100.8, 1000), cfg)).toMatchObject({ triggered: true, reason: "cost", ratio: 150 });
    // 50x the baseline but under the $1 floor: quiet tags must not trip.
    expect(evaluateLoop({ costMicro: 500_000n, requests: 5 }, week(100.8, 1000), cfg).triggered).toBe(false);
    // Above the floor but only 2x a large baseline ($10,080/week = $1/minute).
    expect(evaluateLoop({ costMicro: 2_000_000n, requests: 5 }, week(10_080, 1000), cfg).triggered).toBe(false);
  });

  it("triggers on request rate too, and handles a zero baseline", () => {
    // 10,080 requests/week = 1/minute; 200 this minute is 200x and above the 120 floor.
    expect(evaluateLoop({ costMicro: 0n, requests: 200 }, week(0, 10_080), cfg)).toMatchObject({ triggered: true, reason: "requests", ratio: 200 });
    expect(evaluateLoop({ costMicro: 0n, requests: 100 }, week(0, 10_080), cfg).triggered).toBe(false);
    // Brand-new tag: no baseline, so the floor alone decides.
    expect(evaluateLoop({ costMicro: 3_000_000n, requests: 1 }, week(0, 0), cfg)).toMatchObject({ triggered: true, ratio: null });
    expect(evaluateLoop({ costMicro: 900_000n, requests: 1 }, week(0, 0), cfg).triggered).toBe(false);
  });

  it("does nothing when disabled", () => {
    expect(evaluateLoop({ costMicro: 99_000_000n, requests: 9999 }, week(0, 0), { ...cfg, enabled: false }).triggered).toBe(false);
  });
});

describe("rollup logic", () => {
  const ev = (over: Partial<InsertedEvent>): InsertedEvent => ({
    workspaceId: "w", projectId: "p", ts: new Date("2026-03-10T10:15:00Z"), provider: "openai", model: "gpt-4o", tokensIn: 100, tokensOut: 50,
    tokensCached: 10, costMicro: 1000n, status: "ok", userId: "u1", orgId: null, feature: "chat", ...over,
  });

  it("aggregates per dimension into hourly and daily buckets", () => {
    const { hourly, daily } = aggregateRollups([
      ev({}),
      ev({ ts: new Date("2026-03-10T10:59:59Z"), status: "error" }),
      ev({ ts: new Date("2026-03-10T11:00:00Z"), userId: "u2", costMicro: null }),
    ]);
    const find = (list: typeof hourly, dim: string, value: string, iso: string) =>
      list.find((d) => d.dimension === dim && d.dimensionValue === value && d.bucket.toISOString() === iso);

    expect(find(hourly, "total", "", "2026-03-10T10:00:00.000Z")).toMatchObject({ costMicro: 2000n, requests: 2n, errors: 1n, tokensIn: 200n, unpricedRequests: 0n });
    expect(find(hourly, "total", "", "2026-03-10T11:00:00.000Z")).toMatchObject({ costMicro: 0n, requests: 1n, unpricedRequests: 1n });
    expect(find(daily, "total", "", "2026-03-10T00:00:00.000Z")).toMatchObject({ costMicro: 2000n, requests: 3n, errors: 1n, unpricedRequests: 1n });
    expect(find(daily, "user", "u1", "2026-03-10T00:00:00.000Z")?.requests).toBe(2n);
    expect(find(daily, "org", "", "2026-03-10T00:00:00.000Z")?.requests).toBe(3n); // untagged org goes to ""
    expect(find(daily, "model", "openai/gpt-4o", "2026-03-10T00:00:00.000Z")?.requests).toBe(3n);
    expect(find(daily, "user_feature", `u1${DIM_SEP}chat`, "2026-03-10T00:00:00.000Z")?.costMicro).toBe(2000n);
  });

  it("is commutative and associative: any split or order of the same events gives the same totals", () => {
    const events = Array.from({ length: 60 }, (_, i) => ev({ userId: `u${i % 4}`, costMicro: BigInt(i * 7), ts: new Date(Date.UTC(2026, 2, 10, i % 24, i)) }));
    const merge = (...parts: InsertedEvent[][]) => {
      const acc = new Map<string, bigint>();
      for (const part of parts) for (const d of aggregateRollups(part).daily) acc.set(`${d.dimension}|${d.dimensionValue}`, (acc.get(`${d.dimension}|${d.dimensionValue}`) ?? 0n) + d.costMicro);
      return [...acc.entries()].sort();
    };
    const shuffled = [...events].reverse();
    expect(merge(shuffled.slice(0, 17), shuffled.slice(17, 40), shuffled.slice(40))).toEqual(merge(events));
  });

  it("emits deltas in a deterministic key order (lock ordering)", () => {
    const keys = aggregateRollups([ev({ userId: "b" }), ev({ userId: "a" })]).daily.map((d) => `${d.dimension}|${d.dimensionValue}`);
    expect(keys).toEqual([...keys].sort());
  });
});

describe("event schema", () => {
  const valid = { event_id: uuidv7(), ts: Date.now(), provider: "OpenAI", model: "gpt-4o", tokens_in: 10, tokens_out: 5 };
  it("normalises and strips unknown keys (no prompt or response can be stored)", () => {
    const parsed = usageEventSchema.parse({ ...valid, prompt: "secret", response: "secret", messages: [{ role: "user", content: "secret" }] });
    expect(parsed.provider).toBe("openai");
    expect(Object.keys(parsed).sort()).toEqual(
      ["event_id", "feature", "latency_ms", "model", "org_id", "provider", "status", "tags", "tokens_cached", "tokens_in", "tokens_out", "ts", "user_id"].sort(),
    );
    expect(JSON.stringify(parsed)).not.toContain("secret");
  });
  it("accepts ISO timestamps and clamps cached tokens to input", () => {
    const parsed = usageEventSchema.parse({ ...valid, ts: "2026-03-10T10:00:00Z", tokens_cached: 999 });
    expect(parsed.ts).toBe(Date.parse("2026-03-10T10:00:00Z"));
    expect(parsed.tokens_cached).toBe(10);
  });
  it("rejects bad ids, negative tokens, oversized tags", () => {
    expect(usageEventSchema.safeParse({ ...valid, event_id: "nope" }).success).toBe(false);
    expect(usageEventSchema.safeParse({ ...valid, tokens_in: -1 }).success).toBe(false);
    expect(usageEventSchema.safeParse({ ...valid, tokens_in: 1.5 }).success).toBe(false);
    expect(usageEventSchema.safeParse({ ...valid, user_id: "x".repeat(257) }).success).toBe(false);
    expect(usageEventSchema.safeParse({ ...valid, tags: { note: "y".repeat(300) } }).success).toBe(false);
    expect(usageEventSchema.safeParse({ ...valid, tags: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 1])) }).success).toBe(false);
  });
});

describe("uuidv7", () => {
  it("is a valid, time-ordered v7 UUID", () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
    expect(parseInt(a.replace(/-/g, "").slice(0, 12), 16)).toBe(1_700_000_000_000);
    expect(new Set(Array.from({ length: 1000 }, () => uuidv7())).size).toBe(1000);
  });
});

describe("crypto", () => {
  it("project keys: only the hash is needed to verify", () => {
    const k = generateProjectKey("prod");
    expect(k.key.startsWith("mk_live_")).toBe(true);
    expect(generateProjectKey("staging").key.startsWith("mk_test_")).toBe(true);
    expect(k.hash).toBe(sha256Hex(k.key));
    expect(k.hash).not.toContain(k.key.slice(8));
    expect(k.key.startsWith(k.prefix)).toBe(true);
    expect(looksLikeProjectKey(k.key)).toBe(true);
    expect(looksLikeProjectKey("sk-proj-abc")).toBe(false);
  });

  it("envelope encryption round-trips and is bound to the workspace data key", async () => {
    const kms = new LocalKms(Buffer.alloc(32, 1).toString("base64"));
    const dekA = await newWrappedDek(kms);
    const dekB = await newWrappedDek(kms);
    const sealed = await encryptSecret(kms, dekA, "sk-provider-secret");
    expect(sealed).not.toContain("sk-provider-secret");
    expect(await decryptSecret(kms, dekA, sealed)).toBe("sk-provider-secret");
    expect(await encryptSecret(kms, dekA, "sk-provider-secret")).not.toBe(sealed); // fresh IV every time
    await expect(decryptSecret(kms, dekB, sealed)).rejects.toThrow(); // another workspace's key cannot open it
    await expect(decryptSecret(new LocalKms(Buffer.alloc(32, 2).toString("base64")), dekA, sealed)).rejects.toThrow();
    const tampered = sealed.slice(0, -4) + (sealed.endsWith("AAAA") ? "BBBB" : "AAAA");
    await expect(decryptSecret(kms, dekA, tampered)).rejects.toThrow();
    expect(() => new LocalKms("c2hvcnQ=")).toThrow(/32 bytes/);
  });

  it("webhook signatures verify, and reject tampering and replays", () => {
    const now = 1_800_000_000_000;
    const header = signWebhook("whsec_x", '{"a":1}', now / 1000);
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhook("whsec_x", '{"a":1}', header, 300, now)).toBe(true);
    expect(verifyWebhook("whsec_x", '{"a":2}', header, 300, now)).toBe(false);
    expect(verifyWebhook("whsec_other", '{"a":1}', header, 300, now)).toBe(false);
    expect(verifyWebhook("whsec_x", '{"a":1}', header, 300, now + 301_000)).toBe(false);
    expect(verifyWebhook("whsec_x", '{"a":1}', "garbage", 300, now)).toBe(false);
  });
});

describe("SSRF protection", () => {
  it("blocks private, loopback, link-local, CGNAT and metadata addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "100.63.255.255", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
    expect(isBlockedAddress("not-an-ip")).toBe(true);
  });

  it("validates outbound URLs", () => {
    expect(validateOutboundUrl("https://hooks.slack.com/services/x").hostname).toBe("hooks.slack.com");
    for (const bad of ["ftp://example.com", "file:///etc/passwd", "http://127.0.0.1/", "http://[::1]/", "http://localhost:8080/", "http://169.254.169.254/latest/meta-data", "https://user:pw@example.com/", "http://db.internal/", "not a url"]) {
      expect(() => validateOutboundUrl(bad), bad).toThrow(SsrfError);
    }
    expect(validateOutboundUrl("http://127.0.0.1:9/", { allowPrivate: true }).port).toBe("9");
  });

  it("refuses to connect when DNS resolves to a private address (rebinding-safe)", async () => {
    const dns = (answers: string[]) => (_h: string, _o: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) =>
      cb(null, answers.map((address) => ({ address, family: 4 })));
    const resolve = (answers: string[], allowPrivate = false) =>
      new Promise<string>((ok, fail) => createGuardedLookup(allowPrivate, dns(answers))("evil.example", {}, (err, address) => (err ? fail(err) : ok(address as string))));

    await expect(resolve(["93.184.216.34"])).resolves.toBe("93.184.216.34");
    await expect(resolve(["10.0.0.5"])).rejects.toThrow(SsrfError);
    // One public and one private answer is still refused: an attacker controls which one is used.
    await expect(resolve(["93.184.216.34", "169.254.169.254"])).rejects.toThrow(SsrfError);
    await expect(resolve(["10.0.0.5"], true)).resolves.toBe("10.0.0.5");
    // IP literals never reach DNS, so they are rejected up front.
    await expect(safePost("http://127.0.0.1:9/hook", "{}", {}, { allowPrivate: false })).rejects.toThrow(SsrfError);
  });
});
