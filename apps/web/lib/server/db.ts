import { createDatabase, type Database } from "@marginly/shared/db/client";
import { loadDotEnv, requireEnv } from "@marginly/shared/env";
import { kmsFromEnv, type Kms } from "@marginly/shared/crypto";
import { createRedis, type Redis } from "@marginly/shared/redis";

loadDotEnv();

// Next.js dev reloads modules; keep one pool per process.
const g = globalThis as unknown as {
  __mgApp?: Database;
  __mgAdmin?: Database;
  __mgRedis?: Redis;
  __mgKms?: Kms;
};

/** App role: RLS-bound. Tenant data is only reachable inside database().withWorkspace(...). */
export function database(): Database {
  return (g.__mgApp ??= createDatabase(requireEnv("DATABASE_URL"), { max: 10, applicationName: "marginly-web" }));
}

/** Admin role: used ONLY by /admin. No direct access to tenant tables; see migrations/0003_admin.sql. */
export function adminDatabase(): Database {
  return (g.__mgAdmin ??= createDatabase(requireEnv("DATABASE_URL_ADMIN"), { max: 4, applicationName: "marginly-admin" }));
}

export function redis(): Redis {
  return (g.__mgRedis ??= createRedis(requireEnv("REDIS_URL")));
}

export function kms(): Kms {
  return (g.__mgKms ??= kmsFromEnv());
}

export const appUrl = () => process.env.APP_URL ?? "http://localhost:3000";
export const collectorUrl = () => process.env.COLLECTOR_PUBLIC_URL ?? "http://localhost:4001";
export const gatewayUrl = () => process.env.GATEWAY_PUBLIC_URL ?? "http://localhost:4002";
export const isProd = () => process.env.NODE_ENV === "production";
