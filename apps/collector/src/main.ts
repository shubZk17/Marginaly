import { serve } from "@hono/node-server";
import { createDatabase } from "@marginly/shared/db/client";
import { envInt, loadDotEnv, requireEnv } from "@marginly/shared/env";
import { createLogger } from "@marginly/shared/log";
import { createMetrics } from "@marginly/shared/metrics";
import { cachedPriceBook } from "@marginly/shared/prices";
import { ingestQueue } from "@marginly/shared/queue";
import { createRedis } from "@marginly/shared/redis";
import { createCollector } from "./app";

loadDotEnv();

const log = createLogger("collector");
const database = createDatabase(requireEnv("DATABASE_URL"), { max: 8, applicationName: "marginly-collector" });
const redis = createRedis(requireEnv("REDIS_URL"));
// The queue connection fails fast too: if Redis is down we answer 503 and let the SDK retry,
// rather than holding requests open.
const queue = ingestQueue(createRedis(requireEnv("REDIS_URL")));
queue.on("error", () => undefined);

const app = createCollector({ database, redis, queue, prices: cachedPriceBook(database), log, metrics: createMetrics("collector") });
const port = envInt("COLLECTOR_PORT", 4001);
const server = serve({ fetch: app.fetch, port }, () => log.info("collector started", { port }));

const shutdown = async () => {
  server.close();
  await queue.close().catch(() => undefined);
  redis.disconnect();
  await database.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
