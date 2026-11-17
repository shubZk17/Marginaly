import { serve } from "@hono/node-server";
import { kmsFromEnv } from "@marginly/shared/crypto";
import { createDatabase } from "@marginly/shared/db/client";
import { envInt, loadDotEnv, requireEnv } from "@marginly/shared/env";
import { createLogger } from "@marginly/shared/log";
import { createMetrics } from "@marginly/shared/metrics";
import { cachedPriceBook } from "@marginly/shared/prices";
import { ingestQueue } from "@marginly/shared/queue";
import { createRedis } from "@marginly/shared/redis";
import { createGateway } from "./app";

loadDotEnv();

const log = createLogger("gateway");
const database = createDatabase(requireEnv("DATABASE_URL"), { max: 8, applicationName: "marginly-gateway" });
const redis = createRedis(requireEnv("REDIS_URL"));
const queue = ingestQueue(createRedis(requireEnv("REDIS_URL")));
queue.on("error", () => undefined);

const app = createGateway({ database, redis, queue, prices: cachedPriceBook(database), kms: kmsFromEnv(), log, metrics: createMetrics("gateway"),
  upstreams: {
    ...(process.env.OPENAI_BASE_URL ? { openai: process.env.OPENAI_BASE_URL } : {}),
    ...(process.env.ANTHROPIC_BASE_URL ? { anthropic: process.env.ANTHROPIC_BASE_URL } : {}),
    ...(process.env.GEMINI_BASE_URL ? { gemini: process.env.GEMINI_BASE_URL } : {}),
  },
});
const port = envInt("GATEWAY_PORT", 4002);
const server = serve({ fetch: app.fetch, port }, () => log.info("gateway started", { port }));

const shutdown = async () => {
  server.close();
  await queue.close().catch(() => undefined);
  redis.disconnect();
  await database.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
