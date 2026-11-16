import { Redis, type RedisOptions } from "ioredis";
import type { BudgetWindow } from "./schemas";
import { windowKey } from "./windows";

export type { Redis };

export function createRedis(url: string, opts: RedisOptions = {}): Redis {
  const redis = new Redis(url, {
    // Fail fast instead of queueing forever: callers treat Redis as a best-effort layer.
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    commandTimeout: 2_000,
    retryStrategy: (times) => Math.min(times * 200, 3_000),
    ...opts,
  });
  redis.on("error", () => undefined); // surfaced through failed commands and /ready
  return redis;
}

/** BullMQ needs a blocking connection with no per-request retry limit. */
export function createQueueConnection(url: string): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: null, enableOfflineQueue: true });
  redis.on("error", () => undefined);
  return redis;
}

/** Every key Marginly writes to Redis, in one place. */
export const keys = {
  projectKey: (hash: string) => `pk:${hash}`,
  rateLimit: (projectId: string, second: number) => `rl:${projectId}:${second}`,
  workspaceRate: (workspaceId: string, second: number) => `rlw:${workspaceId}:${second}`,
  quota: (workspaceId: string, month: string) => `q:${workspaceId}:${month}`,
  projectConfig: (projectId: string) => `cfg:${projectId}`,
  /** HASH subject -> spent micro-USD (integer) for one budget window. */
  counter: (budgetId: string, window: BudgetWindow, at: Date) => `bc:${budgetId}:${windowKey(window, at)}`,
  /** SET of subjects at >= 50% of their limit; drives the compact budget-state snapshot. */
  hot: (budgetId: string, window: BudgetWindow, at: Date) => `bh:${budgetId}:${windowKey(window, at)}`,
  /** ZSET of outstanding gateway reservations ("<requestId>:<amount>" scored by expiry ms). */
  reservations: (budgetId: string, window: BudgetWindow, at: Date, field: string) =>
    `br:${budgetId}:${windowKey(window, at)}:${field}`,
  loopMinute: (projectId: string, dimension: string, value: string, minute: number) =>
    `lm:${projectId}:${dimension}:${minute}:${value}`,
  loopBaseline: (projectId: string, dimension: string, value: string) => `lb:${projectId}:${dimension}:${value}`,
  budgetState: (projectId: string) => `bs:${projectId}`,
  entityPlan: (projectId: string, kind: string, externalId: string) => `ep:${projectId}:${kind}:${externalId}`,
  lastEvent: (projectId: string) => `le:${projectId}`,
  /** Platform metrics surfaced in the admin console. */
  metricIngestLatency: (minute: number) => `m:ingest:${minute}`,
  metricIngestCount: (workspaceId: string, hour: number) => `m:wsi:${hour}:${workspaceId}`,
  metricDrift: "m:drift",
  metricQueue: "m:queue",
} as const;

/**
 * reserve: atomically check every applicable hard budget and, if all have room, record a
 * reservation of the worst-case cost against each.
 *
 * KEYS  = [counter_1, reservations_1, ..., counter_n, reservations_n]
 * ARGV  = [now_ms, expires_ms, request_id, amount, n, field_1, limit_1, ..., field_n, limit_n]
 * Reply = {1} when reserved, or {0, index, spent, reserved} naming the first exhausted budget.
 *
 * Amounts are integer micro-USD. Lua numbers are doubles, exact up to 2^53 micro-USD (~$9 billion).
 */
export const RESERVE_LUA = `
local now = tonumber(ARGV[1])
local amount = tonumber(ARGV[4])
local n = tonumber(ARGV[5])
for i = 1, n do
  local rk = KEYS[2 * i]
  redis.call('ZREMRANGEBYSCORE', rk, '-inf', now)
  local spent = tonumber(redis.call('HGET', KEYS[2 * i - 1], ARGV[4 + 2 * i]) or '0')
  local reserved = 0
  for _, m in ipairs(redis.call('ZRANGE', rk, 0, -1)) do
    reserved = reserved + tonumber(string.match(m, ':(%d+)$'))
  end
  if spent + reserved + amount > tonumber(ARGV[5 + 2 * i]) then
    return {0, i, string.format('%.0f', spent), string.format('%.0f', reserved)}
  end
end
local member = ARGV[3] .. ':' .. ARGV[4]
for i = 1, n do
  redis.call('ZADD', KEYS[2 * i], ARGV[2], member)
  redis.call('PEXPIRE', KEYS[2 * i], tonumber(ARGV[2]) - now + 60000)
end
return {1}
`;

/**
 * settle: swap the worst-case reservation for one of the real cost, held for a short time.
 *
 * The real cost reaches the spent counter through the normal event pipeline (the gateway emits
 * a usage event). Until that event is committed, this short-lived hold keeps the spend visible
 * to concurrent reservations; it then expires by itself, so a crashed gateway cannot leak it.
 *
 * KEYS  = [reservations_1, ..., reservations_n]
 * ARGV  = [request_id, reserved_amount, actual_amount, hold_expires_ms]
 */
export const SETTLE_LUA = `
local old = ARGV[1] .. ':' .. ARGV[2]
for i = 1, #KEYS do
  redis.call('ZREM', KEYS[i], old)
  if tonumber(ARGV[3]) > 0 then
    redis.call('ZADD', KEYS[i], ARGV[4], ARGV[1] .. ':' .. ARGV[3])
  end
end
return #KEYS
`;

/**
 * Reconciliation compare-and-set: overwrite a counter field with the value derived from
 * Postgres only if it still holds the value we read before querying. If a worker incremented
 * it in between, skip this round rather than clobber a fresh increment.
 *
 * KEYS = [counter]   ARGV = [field, expected ('' = absent), new_value, ttl_seconds]
 */
export const CAS_SET_LUA = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if (cur or '') ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
return 1
`;

/** Fixed-window limiter: INCRBY then set a short TTL on first touch. Returns the new count. */
export const RATE_LUA = `
local v = redis.call('INCRBY', KEYS[1], ARGV[1])
if v == tonumber(ARGV[1]) then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end
return v
`;
