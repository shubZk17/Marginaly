import { createServer } from "node:http";
import { sql } from "@marginly/shared/db/client";
import { envInt, loadDotEnv, requireEnv } from "@marginly/shared/env";
import {
  deadLetterQueue, INGEST_QUEUE, ingestQueue, MAINTENANCE_QUEUE, maintenanceQueue, type IngestJob, type MaintenanceJobName,
} from "@marginly/shared/queue";
import { createQueueConnection, keys } from "@marginly/shared/redis";
import { Worker } from "bullmq";
import { closeWorkerContext, createWorkerContext, type WorkerContext } from "./context";
import { sendWeeklyDigests } from "./jobs/digest";
import { dispatchAlerts } from "./jobs/dispatch";
import { partitionsAndRetention, repriceUnpriced } from "./jobs/maintenance";
import { reconcileCounters } from "./jobs/reconcile";
import { processBatch } from "./pipeline";

loadDotEnv();

const SCHEDULES: { name: MaintenanceJobName; every?: number; pattern?: string }[] = [
  { name: "dispatch-alerts", every: 5_000 },
  { name: "queue-metrics", every: 15_000 },
  { name: "reconcile-counters", every: 120_000 },
  { name: "reprice-unpriced", every: 3_600_000 },
  { name: "partitions-and-retention", pattern: "15 0 * * *" },
  { name: "weekly-digest", pattern: "0 8 * * 1" },
];

async function main(): Promise<void> {
  const ctx = createWorkerContext();
  const redisUrl = requireEnv("REDIS_URL");
  const ingest = ingestQueue(createQueueConnection(redisUrl));
  const dlq = deadLetterQueue(createQueueConnection(redisUrl));
  const maintenance = maintenanceQueue(createQueueConnection(redisUrl));

  const queueMetrics = async () => {
    const [waiting, delayed, dead] = await Promise.all([ingest.getWaitingCount(), ingest.getDelayedCount(), dlq.count()]);
    const [oldest] = await ingest.getWaiting(0, 0);
    const lag = oldest ? Math.max(0, Date.now() - oldest.timestamp) : 0;
    ctx.metrics.queueDepth.set({ queue: INGEST_QUEUE }, waiting + delayed);
    ctx.metrics.queueLagMs.set(lag);
    ctx.metrics.dlqDepth.set(dead);
    await ctx.redis.set(keys.metricQueue, JSON.stringify({ at: new Date().toISOString(), waiting, delayed, dlq: dead, lag_ms: lag }), "EX", 300);
  };

  const handlers: Record<MaintenanceJobName, (ctx: WorkerContext) => Promise<unknown>> = {
    "reconcile-counters": (c) => reconcileCounters(c),
    "dispatch-alerts": (c) => dispatchAlerts(c),
    "partitions-and-retention": (c) => partitionsAndRetention(c),
    "reprice-unpriced": (c) => repriceUnpriced(c),
    "weekly-digest": (c) => sendWeeklyDigests(c),
    "queue-metrics": queueMetrics,
  };

  const ingestWorker = new Worker<IngestJob>(INGEST_QUEUE, (job) => processBatch(ctx, job.data), {
    connection: createQueueConnection(redisUrl),
    concurrency: envInt("WORKER_CONCURRENCY", 8),
  });
  ingestWorker.on("failed", (job, err) => {
    if (!job) return;
    const final = job.attemptsMade >= (job.opts.attempts ?? 1);
    ctx.metrics.workerFailures.inc({ queue: INGEST_QUEUE, final: String(final) });
    ctx.log.warn("ingest job failed", { job_id: job.id, attempt: job.attemptsMade, final, err });
    // Out of retries: park the batch in the dead-letter queue for inspection and replay (admin console).
    if (final) {
      dlq.add("dead", { ...job.data, failedReason: err.message, failedAt: Date.now() }, { jobId: `dlq-${job.id}` }).catch((e) =>
        ctx.log.error("could not write to DLQ", { job_id: job.id, err: e }),
      );
    }
  });

  const maintenanceWorker = new Worker(
    MAINTENANCE_QUEUE,
    async (job) => handlers[job.name as MaintenanceJobName]?.(ctx),
    { connection: createQueueConnection(redisUrl), concurrency: 2 },
  );
  maintenanceWorker.on("failed", (job, err) => {
    ctx.metrics.workerFailures.inc({ queue: MAINTENANCE_QUEUE, final: "true" });
    ctx.log.warn("maintenance job failed", { name: job?.name, err });
  });

  for (const s of SCHEDULES) {
    await maintenance.upsertJobScheduler(
      s.name,
      s.every ? { every: s.every } : { pattern: s.pattern! },
      { name: s.name, opts: { removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } } },
    );
  }
  // On boot: make sure partitions exist and rebuild counters (covers a Redis that came back empty).
  await partitionsAndRetention(ctx).catch((err) => ctx.log.error("startup partition maintenance failed", { err }));
  await reconcileCounters(ctx).catch((err) => ctx.log.error("startup reconciliation failed", { err }));

  const port = envInt("WORKER_PORT", 4003);
  const server = createServer(async (req, res) => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": ctx.metrics.registry.contentType });
      return res.end(await ctx.metrics.registry.metrics());
    }
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"ok":true}');
    }
    if (req.url === "/ready") {
      try {
        await Promise.all([ctx.app.db.execute(sql`select 1`), ctx.redis.ping()]);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"ready":true}');
      } catch (err) {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ready: false, error: (err as Error).message }));
      }
    }
    res.writeHead(404).end();
  }).listen(port, () => ctx.log.info("worker started", { port }));

  const shutdown = async () => {
    ctx.log.info("shutting down");
    server.close();
    await Promise.allSettled([ingestWorker.close(), maintenanceWorker.close()]);
    await Promise.allSettled([ingest.close(), dlq.close(), maintenance.close()]);
    await closeWorkerContext(ctx);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
