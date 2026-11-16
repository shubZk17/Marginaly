/**
 * Drizzle table definitions. The source of truth for DDL is packages/shared/migrations/*.sql
 * (partitioning, RLS and SECURITY DEFINER functions are not expressible in drizzle-kit);
 * these definitions exist for typed queries and must mirror the SQL.
 */
import { bigint, boolean, date, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

const micro = (name: string) => bigint(name, { mode: "bigint" });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  name: text("name").notNull().default(""),
  passwordHash: text("password_hash"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const oauthAccounts = pgTable(
  "oauth_accounts",
  {
    provider: text("provider").notNull(),
    providerUserId: text("provider_user_id").notNull(),
    userId: uuid("user_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerUserId] })],
);

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  tokenHash: text("token_hash").notNull(),
  userId: uuid("user_id").notNull(),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const workspaces = pgTable("workspaces", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  status: text("status").$type<"active" | "suspended">().notNull().default("active"),
  planTier: text("plan_tier").$type<"free" | "paid">().notNull().default("free"),
  trialEndsAt: ts("trial_ends_at"),
  ingestQuotaMonth: bigint("ingest_quota_month", { mode: "bigint" }).notNull().default(1_000_000n),
  ingestRatePerSec: integer("ingest_rate_per_sec").notNull().default(2000),
  retentionDays: integer("retention_days").notNull().default(30),
  wrappedDek: text("wrapped_dek"),
  signupEmailDomain: text("signup_email_domain"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text("role").$type<"owner" | "admin" | "member" | "viewer">().notNull().default("owner"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
);

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  name: text("name").notNull(),
  env: text("env").$type<"prod" | "staging">().notNull().default("prod"),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  firstEventAt: ts("first_event_at"),
  lastEventAt: ts("last_event_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const projectKeys = pgTable("project_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  projectId: uuid("project_id").notNull(),
  name: text("name").notNull().default("default"),
  keyHash: text("key_hash").notNull(),
  prefix: text("prefix").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastUsedAt: ts("last_used_at"),
  revokedAt: ts("revoked_at"),
  disabledByAdmin: boolean("disabled_by_admin").notNull().default(false),
});

export const providerConnections = pgTable("provider_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  projectId: uuid("project_id").notNull(),
  provider: text("provider").$type<"openai" | "anthropic" | "gemini">().notNull(),
  encryptedKey: text("encrypted_key").notNull(),
  keyHint: text("key_hint").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const plans = pgTable("plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  projectId: uuid("project_id").notNull(),
  name: text("name").notNull(),
  entityKind: text("entity_kind").$type<"user" | "org">().notNull().default("user"),
  priceMicro: micro("price_micro").notNull().default(0n),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const entityPlans = pgTable(
  "entity_plans",
  {
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    kind: text("kind").$type<"user" | "org">().notNull(),
    externalId: text("external_id").notNull(),
    planId: uuid("plan_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.kind, t.externalId] })],
);

export const revenue = pgTable("revenue", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  projectId: uuid("project_id").notNull(),
  kind: text("kind").$type<"user" | "org">().notNull(),
  externalId: text("external_id").notNull(),
  planId: uuid("plan_id"),
  amountMicro: micro("amount_micro").notNull(),
  period: date("period", { mode: "string" }).notNull(),
  source: text("source").$type<"manual" | "csv" | "stripe">().notNull().default("manual"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const budgets = pgTable("budgets", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  projectId: uuid("project_id").notNull(),
  name: text("name").notNull(),
  scope: text("scope").$type<"user" | "org" | "plan" | "feature" | "project">().notNull(),
  scopeValue: text("scope_value"),
  window: text("window").$type<"day" | "month">().notNull(),
  thresholdMicro: micro("threshold_micro").notNull(),
  action: text("action").$type<"soft" | "hard">().notNull(),
  failMode: text("fail_mode").$type<"open" | "closed">().notNull().default("open"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const budgetOverrides = pgTable("budget_overrides", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  projectId: uuid("project_id").notNull(),
  dimension: text("dimension").$type<"user" | "org" | "feature">().notNull(),
  value: text("value").notNull(),
  kind: text("kind").$type<"allowlist" | "vip" | "raise" | "block">().notNull(),
  budgetId: uuid("budget_id"),
  raiseMicro: micro("raise_micro"),
  expiresAt: ts("expires_at"),
  reason: text("reason"),
  createdBy: text("created_by").notNull().default("user"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const alertChannels = pgTable("alert_channels", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  kind: text("kind").$type<"email" | "slack" | "webhook">().notNull(),
  target: text("target").notNull(),
  secret: text("secret"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const alerts = pgTable("alerts", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  projectId: uuid("project_id"),
  kind: text("kind").notNull(),
  severity: text("severity").$type<"info" | "warning" | "critical">().notNull().default("warning"),
  title: text("title").notNull(),
  body: jsonb("body").$type<Record<string, unknown>>().notNull().default({}),
  dedupeKey: text("dedupe_key").notNull(),
  cooldownKey: text("cooldown_key"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const priceTable = pgTable("price_table", {
  id: uuid("id").primaryKey().defaultRandom(),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  inputMicroPerMtok: micro("input_micro_per_mtok").notNull(),
  outputMicroPerMtok: micro("output_micro_per_mtok").notNull(),
  cachedMicroPerMtok: micro("cached_micro_per_mtok").notNull(),
  effectiveFrom: ts("effective_from").notNull(),
  verified: boolean("verified").notNull().default(false),
  note: text("note"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const auditLog = pgTable("audit_log", {
  id: bigint("id", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  workspaceId: uuid("workspace_id"),
  actorType: text("actor_type").$type<"user" | "admin" | "system">().notNull(),
  actorId: text("actor_id"),
  action: text("action").notNull(),
  target: text("target"),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const adminUsers = pgTable("admin_users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  passwordHash: text("password_hash").notNull(),
  totpSecret: text("totp_secret"),
  totpEnabled: boolean("totp_enabled").notNull().default(false),
  disabled: boolean("disabled").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const adminSessions = pgTable("admin_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  tokenHash: text("token_hash").notNull(),
  adminId: uuid("admin_id").notNull(),
  totpVerified: boolean("totp_verified").notNull().default(false),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const viewAsTokens = pgTable("view_as_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  tokenHash: text("token_hash").notNull(),
  adminId: uuid("admin_id").notNull(),
  workspaceId: uuid("workspace_id").notNull(),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const featureFlags = pgTable("feature_flags", {
  key: text("key").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  description: text("description").notNull().default(""),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const announcements = pgTable("announcements", {
  id: uuid("id").primaryKey().defaultRandom(),
  message: text("message").notNull(),
  level: text("level").$type<"info" | "warning">().notNull().default("info"),
  active: boolean("active").notNull().default(true),
  createdAt: ts("created_at").notNull().defaultNow(),
});
