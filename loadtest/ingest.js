// k6 load test for the collector: sustained events/second on POST /v1/events.
//
//   k6 run -e MARGINLY_KEY=mk_live_... loadtest/ingest.js
//   k6 run -e MARGINLY_KEY=mk_live_... -e EVENTS_PER_SEC=1000 -e BATCH=10 -e DURATION=5m \
//          -e COLLECTOR_URL=http://localhost:4001 --summary-export=loadtest/report.json loadtest/ingest.js
//
// Defaults: 1,000 events/s as 100 requests/s of 10 events, for 5 minutes (300,000 events).
// Before running, give the test workspace headroom in the admin console: the default
// free-tier quota is 1,000,000 events per month and the rate limit 2,000 events/s per project.
// Run the worker too, or the queue just grows (that is fine for measuring ingest alone).
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const KEY = __ENV.MARGINLY_KEY;
const URL = `${__ENV.COLLECTOR_URL || "http://localhost:4001"}/v1/events`;
const EVENTS_PER_SEC = Number(__ENV.EVENTS_PER_SEC || 1000);
const BATCH = Number(__ENV.BATCH || 10);
const RATE = Math.max(1, Math.round(EVENTS_PER_SEC / BATCH));

if (!KEY) throw new Error("pass the project key: -e MARGINLY_KEY=mk_live_...");

export const options = {
  scenarios: {
    ingest: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: __ENV.DURATION || "5m",
      preAllocatedVUs: Math.max(20, RATE),
      maxVUs: Math.max(200, RATE * 4),
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{expected_response:true}": ["p(95)<100", "p(99)<250"],
    dropped_iterations: ["count<1"],
  },
};

const accepted = new Counter("events_accepted");

const MODELS = [["openai", "gpt-4o-mini"], ["openai", "gpt-4o"], ["anthropic", "claude-haiku-4-5"], ["gemini", "gemini-2.5-flash"]];
const FEATURES = ["chat", "search", "summarize", "agent"];

function uuid() {
  // ponytail: Math.random v4 is plenty for test ids; the collector only needs uniqueness.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export default function () {
  const now = Date.now();
  const events = [];
  for (let i = 0; i < BATCH; i++) {
    const [provider, model] = MODELS[(Math.random() * MODELS.length) | 0];
    events.push({
      event_id: uuid(), ts: now, provider, model,
      tokens_in: 200 + ((Math.random() * 3000) | 0), tokens_out: 50 + ((Math.random() * 800) | 0),
      latency_ms: 300 + ((Math.random() * 2000) | 0),
      user_id: `load_user_${(Math.random() * 500) | 0}`, org_id: `load_org_${(Math.random() * 50) | 0}`,
      feature: FEATURES[(Math.random() * FEATURES.length) | 0],
    });
  }
  const res = http.post(URL, JSON.stringify({ events }), {
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    tags: { name: "POST /v1/events" },
  });
  if (check(res, { "202 accepted": (r) => r.status === 202 })) accepted.add(BATCH);
}
