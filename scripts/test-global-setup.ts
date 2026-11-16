/**
 * Vitest global setup: gives the integration tests a real Postgres and a real Redis.
 *
 * Postgres: the database named in the DATABASE_URL* variables with "_test" appended
 *           (override with TEST_DATABASE_NAME). Its public schema is dropped and re-migrated.
 * Redis:    TEST_REDIS_URL if set, otherwise a throwaway redis-memory-server instance.
 */
import pg from "pg";
import { RedisMemoryServer } from "redis-memory-server";
import { migrate } from "../packages/shared/src/db/migrate";
import { loadDotEnv } from "../packages/shared/src/env";

let redisServer: RedisMemoryServer | undefined;

const URL_VARS = ["DATABASE_URL_OWNER", "DATABASE_URL", "DATABASE_URL_SYSTEM", "DATABASE_URL_ADMIN"] as const;

export async function setup(): Promise<void> {
  loadDotEnv();
  const ownerRaw = process.env.DATABASE_URL_OWNER;
  if (!ownerRaw) throw new Error("DATABASE_URL_OWNER is not set (copy .env.example to .env)");
  const baseName = new URL(ownerRaw).pathname.slice(1);
  const testName = process.env.TEST_DATABASE_NAME ?? (baseName.endsWith("_test") ? baseName : `${baseName}_test`);
  if (!testName.endsWith("_test")) throw new Error(`refusing to reset database "${testName}": test databases must end in _test`);

  const admin = new pg.Client({ connectionString: ownerRaw });
  await admin.connect();
  const exists = await admin.query("select 1 from pg_database where datname = $1", [testName]);
  if (!exists.rowCount) await admin.query(`create database "${testName}"`);
  await admin.end();

  for (const v of URL_VARS) {
    const u = new URL(process.env[v]!);
    u.pathname = `/${testName}`;
    process.env[v] = u.toString();
  }

  const owner = new pg.Client({ connectionString: process.env.DATABASE_URL_OWNER });
  await owner.connect();
  await owner.query("drop schema public cascade; create schema public;");
  await owner.end();
  await migrate(process.env.DATABASE_URL_OWNER!, () => undefined);

  if (process.env.TEST_REDIS_URL) {
    process.env.REDIS_URL = process.env.TEST_REDIS_URL;
  } else {
    redisServer = new RedisMemoryServer();
    process.env.REDIS_URL = `redis://${await redisServer.getHost()}:${await redisServer.getPort()}`;
  }
  process.env.KMS_MASTER_KEY ??= Buffer.alloc(32, 7).toString("base64");
  process.env.ALLOW_PRIVATE_WEBHOOKS = "1";
  process.env.LOG_LEVEL = "silent";
  delete process.env.SMTP_URL;
}

export async function teardown(): Promise<void> {
  await redisServer?.stop();
}
