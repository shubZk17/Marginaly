import { z } from "zod";

export const PROVIDERS = ["openai", "anthropic", "gemini"] as const;
export type Provider = (typeof PROVIDERS)[number];

const tag = z.string().min(1).max(256);
const optionalTag = tag.nullish().transform((v) => v ?? null);

/**
 * One usage event. Metadata only: there is deliberately no field that can carry prompt or
 * response content, and unknown keys are stripped before anything is stored.
 */
export const usageEventSchema = z
  .object({
    event_id: z.uuid(),
    /** Client-fixed timestamp: unix ms or ISO-8601. Retries must resend the same value. */
    ts: z.union([z.number().int().positive(), z.iso.datetime({ offset: true })]),
    provider: z.string().min(1).max(32).transform((s) => s.toLowerCase()),
    model: z.string().min(1).max(128),
    tokens_in: z.number().int().min(0).max(2_000_000_000).default(0),
    tokens_out: z.number().int().min(0).max(2_000_000_000).default(0),
    tokens_cached: z.number().int().min(0).max(2_000_000_000).default(0),
    latency_ms: z.number().int().min(0).max(86_400_000).nullish().transform((v) => v ?? null),
    status: z.enum(["ok", "error"]).default("ok"),
    user_id: optionalTag,
    org_id: optionalTag,
    feature: optionalTag,
    tags: z
      .record(z.string().max(64), z.union([z.string().max(256), z.number(), z.boolean()]))
      .refine((t) => Object.keys(t).length <= 20, "at most 20 tags")
      .default({}),
  })
  .transform((e) => ({
    ...e,
    ts: typeof e.ts === "number" ? e.ts : Date.parse(e.ts),
    tokens_cached: Math.min(e.tokens_cached, e.tokens_in),
  }));

/** Normalised event as it travels through the queue. `ts` is unix ms. */
export type UsageEvent = z.output<typeof usageEventSchema>;
export type UsageEventInput = z.input<typeof usageEventSchema>;

export const MAX_EVENTS_PER_REQUEST = 1000;
export const MAX_BODY_BYTES = 1_048_576;

export const eventsBodySchema = z.object({
  events: z.array(z.unknown()).min(1).max(MAX_EVENTS_PER_REQUEST),
});

export const BUDGET_SCOPES = ["user", "org", "plan", "feature", "project"] as const;
export const BUDGET_WINDOWS = ["day", "month"] as const;
export const BUDGET_ACTIONS = ["soft", "hard"] as const;
export const FAIL_MODES = ["open", "closed"] as const;
export type BudgetScope = (typeof BUDGET_SCOPES)[number];
export type BudgetWindow = (typeof BUDGET_WINDOWS)[number];
export type BudgetAction = (typeof BUDGET_ACTIONS)[number];
export type FailMode = (typeof FAIL_MODES)[number];

export const usdAmountSchema = z
  .string()
  .trim()
  .regex(/^\$?\d{1,9}(,\d{3})*(\.\d{1,6})?$/, "enter a dollar amount like 25 or 25.50");

export const budgetInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    scope: z.enum(BUDGET_SCOPES),
    /** Specific user/org/feature/plan id. Empty = "each" (every user, every org, ...). */
    scopeValue: z.string().trim().max(256).nullish().transform((v) => (v ? v : null)),
    window: z.enum(BUDGET_WINDOWS),
    thresholdUsd: usdAmountSchema,
    action: z.enum(BUDGET_ACTIONS),
    failMode: z.enum(FAIL_MODES).default("open"),
  })
  .refine((b) => b.scope !== "plan" || b.scopeValue !== null, { message: "pick a plan", path: ["scopeValue"] })
  .transform((b) => (b.scope === "project" ? { ...b, scopeValue: null } : b));

export const OVERRIDE_KINDS = ["allowlist", "vip", "raise", "block"] as const;
export type OverrideKind = (typeof OVERRIDE_KINDS)[number];

export const overrideInputSchema = z
  .object({
    dimension: z.enum(["user", "org", "feature"]),
    value: tag,
    kind: z.enum(OVERRIDE_KINDS),
    raiseUsd: usdAmountSchema.or(z.literal("")).nullish().transform((v) => v || null),
    expiresInHours: z.coerce.number().int().min(0).max(24 * 365).nullish().transform((v) => v || null),
    reason: z.string().max(280).nullish().transform((v) => v || null),
  })
  .refine((o) => o.kind !== "raise" || (o.raiseUsd !== null && o.expiresInHours !== null), {
    message: "a temporary raise needs an amount and an expiry",
    path: ["raiseUsd"],
  });

export const loopDetectorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Trigger when the current minute exceeds this multiple of the trailing 7-day per-minute baseline. */
  multiplier: z.number().min(2).max(1000).default(10),
  /** ...AND exceeds these absolute floors (per tag, per minute). Micro-USD as a decimal string. */
  floorCostMicro: z.string().regex(/^\d{1,15}$/).default("1000000"),
  floorRequests: z.number().int().min(1).default(120),
  autoBlock: z.boolean().default(false),
  blockMinutes: z.number().int().min(1).max(10_080).default(30),
});
export type LoopDetectorConfig = z.output<typeof loopDetectorConfigSchema>;

export const signupSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.email().max(254).transform((e) => e.toLowerCase()),
  password: z.string().min(10, "use at least 10 characters").max(200),
  workspace: z.string().trim().min(1).max(120),
});

export const loginSchema = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(1).max(200),
});
