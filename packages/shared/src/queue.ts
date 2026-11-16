import { Queue, type JobsOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { UsageEvent } from "./schemas";

export const INGEST_QUEUE = "ingest";
export const INGEST_DLQ = "ingest-dlq";
export const MAINTENANCE_QUEUE = "maintenance";

/** One collector request = one job = one worker transaction. Always a single project. */
export interface IngestJob {
  workspaceId: string;
  projectId: string;
  receivedAt: number;
  events: UsageEvent[];
}

export interface DeadLetterJob extends IngestJob {
  failedReason: string;
  failedAt: number;
}

export const INGEST_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 1_000 },
  removeOnComplete: { count: 1_000 },
  // Failed jobs are copied to the DLQ by the worker, so the failed set does not need to grow.
  removeOnFail: { count: 1_000 },
};

export type MaintenanceJobName =
  | "reconcile-counters"
  | "dispatch-alerts"
  | "partitions-and-retention"
  | "reprice-unpriced"
  | "weekly-digest"
  | "queue-metrics";

export function ingestQueue(connection: Redis): Queue<IngestJob> {
  return new Queue<IngestJob>(INGEST_QUEUE, { connection, defaultJobOptions: INGEST_JOB_OPTIONS });
}

export function deadLetterQueue(connection: Redis): Queue<DeadLetterJob> {
  return new Queue<DeadLetterJob>(INGEST_DLQ, { connection });
}

export function maintenanceQueue(connection: Redis): Queue<Record<string, unknown>> {
  return new Queue(MAINTENANCE_QUEUE, { connection });
}
