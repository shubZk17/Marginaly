import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** One registry per service process, exposed at GET /metrics in Prometheus text format. */
export function createMetrics(service: string) {
  const registry = new Registry();
  registry.setDefaultLabels({ service });
  collectDefaultMetrics({ register: registry });
  const ms = [1, 2, 5, 10, 20, 40, 80, 160, 320, 640, 1280, 2560, 5000];
  return {
    registry,
    httpDuration: new Histogram({
      name: "marginly_http_request_duration_ms", help: "HTTP request duration", labelNames: ["route", "status"],
      buckets: ms, registers: [registry],
    }),
    ingestEvents: new Counter({
      name: "marginly_ingest_events_total", help: "Events by outcome", labelNames: ["outcome"], registers: [registry],
    }),
    ingestErrors: new Counter({
      name: "marginly_ingest_errors_total", help: "Ingest requests rejected or failed", labelNames: ["reason"], registers: [registry],
    }),
    queueLagMs: new Gauge({
      name: "marginly_queue_lag_ms", help: "Age of the oldest waiting ingest job", registers: [registry],
    }),
    queueDepth: new Gauge({
      name: "marginly_queue_depth", help: "Jobs waiting", labelNames: ["queue"], registers: [registry],
    }),
    dlqDepth: new Gauge({ name: "marginly_dlq_depth", help: "Jobs in the dead-letter queue", registers: [registry] }),
    workerFailures: new Counter({
      name: "marginly_worker_failures_total", help: "Worker job failures", labelNames: ["queue", "final"], registers: [registry],
    }),
    freshnessMs: new Histogram({
      name: "marginly_data_freshness_ms", help: "Event received -> committed and counted",
      buckets: [50, 100, 250, 500, 1000, 2500, 5000, 15000, 30000, 60000, 120000], registers: [registry],
    }),
    enforcementLagMs: new Histogram({
      name: "marginly_enforcement_lag_ms", help: "Event timestamp -> budget counters updated",
      buckets: [50, 100, 250, 500, 1000, 2500, 5000, 15000, 30000, 60000, 120000], registers: [registry],
    }),
    counterDriftMicro: new Gauge({
      name: "marginly_counter_drift_micro_usd", help: "Absolute Redis-vs-Postgres drift found by the last reconciliation", registers: [registry],
    }),
    counterCorrections: new Counter({
      name: "marginly_counter_corrections_total", help: "Counter fields corrected by reconciliation", registers: [registry],
    }),
    gatewayOverheadMs: new Histogram({
      name: "marginly_gateway_overhead_ms", help: "Time the gateway adds before forwarding upstream", buckets: ms, registers: [registry],
    }),
    alertsDispatched: new Counter({
      name: "marginly_alerts_dispatched_total", help: "Alert deliveries", labelNames: ["channel", "outcome"], registers: [registry],
    }),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
