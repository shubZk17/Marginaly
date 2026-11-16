/**
 * Local Redis without Docker:  npm run dev:infra
 *
 * Starts a throwaway Redis-compatible server (redis-memory-server; Memurai on Windows) on the
 * port from REDIS_URL and keeps it running until Ctrl+C. Data is in memory only, which is fine:
 * Marginly rebuilds its Redis state from Postgres.
 *
 * Postgres is not started here: use `docker compose up postgres` or any local PostgreSQL 16+.
 */
import { existsSync } from "node:fs";
import { RedisMemoryServer } from "redis-memory-server";

if (existsSync(".env")) process.loadEnvFile(".env");
const port = Number(new URL(process.env.REDIS_URL ?? "redis://localhost:6379").port || 6379);

const server = new RedisMemoryServer({ instance: { port } });
const host = await server.getHost();
console.log(`redis ready on redis://${host}:${await server.getPort()} (Ctrl+C to stop)`);

const stop = async () => {
  await server.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => undefined, 1 << 30);
