import { looksLikeProjectKey, sha256Hex } from "./crypto";
import { rows, sql, type Database } from "./db/client";
import { keys, type Redis } from "./redis";

export interface ProjectAuth {
  keyId: string;
  projectId: string;
  workspaceId: string;
  env: "prod" | "staging";
  /** False when the key is revoked, disabled by an admin, or the workspace is suspended. */
  usable: boolean;
  ingestQuotaMonth: number;
  ingestRatePerSec: number;
}

const LOCAL_TTL_MS = 10_000;
const REDIS_TTL_SECONDS = 60;
const local = new Map<string, { at: number; auth: ProjectAuth | null }>();

/** Extract a project key from the header shapes the collector, gateway and provider SDKs use. */
export function extractProjectKey(headers: { get(name: string): string | null | undefined }, url?: URL): string | null {
  const auth = headers.get("authorization");
  const candidates = [
    auth?.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null,
    headers.get("x-marginly-key"),
    headers.get("x-api-key"),
    headers.get("x-goog-api-key"),
    url?.searchParams.get("key"),
  ];
  for (const c of candidates) if (c && looksLikeProjectKey(c)) return c;
  return null;
}

/**
 * Resolve a project key: process memory (10s) -> Redis (60s) -> Postgres. Only the sha256 of
 * the key is ever used as a lookup or cache key. Unknown keys are cached too (negative cache)
 * so a flood of bad keys does not reach the database. Revocation takes effect within ~70s, or
 * immediately when the web app deletes the cache entry (it does on revoke/rotate).
 */
export async function authenticateProjectKey(database: Database, redis: Redis, key: string): Promise<ProjectAuth | null> {
  const hash = sha256Hex(key);
  const now = Date.now();
  const hit = local.get(hash);
  if (hit && now - hit.at < LOCAL_TTL_MS) return hit.auth;

  let auth: ProjectAuth | null | undefined;
  try {
    const cached = await redis.get(keys.projectKey(hash));
    if (cached !== null) auth = cached === "" ? null : (JSON.parse(cached) as ProjectAuth);
  } catch {
    // Redis unavailable: fall through to Postgres.
  }
  if (auth === undefined) {
    const [r] = await rows<{
      key_id: string; project_id: string; workspace_id: string; env: "prod" | "staging"; usable: boolean;
      ingest_quota_month: bigint; ingest_rate_per_sec: number;
    }>(database.db, sql`select * from auth_project_key(${hash})`);
    auth = r
      ? {
          keyId: r.key_id, projectId: r.project_id, workspaceId: r.workspace_id, env: r.env, usable: r.usable,
          ingestQuotaMonth: Number(r.ingest_quota_month), ingestRatePerSec: r.ingest_rate_per_sec,
        }
      : null;
    redis.set(keys.projectKey(hash), auth ? JSON.stringify(auth) : "", "EX", REDIS_TTL_SECONDS).catch(() => undefined);
  }
  local.set(hash, { at: now, auth });
  if (local.size > 20_000) local.clear();
  return auth;
}

export async function invalidateProjectKey(redis: Redis, keyHash: string): Promise<void> {
  local.delete(keyHash);
  await redis.del(keys.projectKey(keyHash)).catch(() => undefined);
}

export function clearLocalKeyCache(): void {
  local.clear();
}
