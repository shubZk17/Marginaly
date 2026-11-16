type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

// Belt and braces: even if a caller passes one of these, it never reaches the log stream.
const REDACT = /^(authorization|api[-_]?key|x-api-key|x-goog-api-key|password|secret|token|provider[-_]?key|key)$/i;

function clean(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  return value;
}

/** Structured JSON logger: one object per line with ts, level, service, msg and any fields (e.g. request_id). */
export function createLogger(service: string, base: Record<string, unknown> = {}): Logger {
  const min = process.env.LOG_LEVEL === "silent" ? 100 : (ORDER[(process.env.LOG_LEVEL as Level) ?? "info"] ?? 20);
  const emit = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < min) return;
    const line: Record<string, unknown> = { ts: new Date().toISOString(), level, service, msg };
    for (const [k, v] of Object.entries({ ...base, ...fields })) line[k] = REDACT.test(k) ? "[redacted]" : clean(v);
    (level === "error" || level === "warn" ? process.stderr : process.stdout).write(JSON.stringify(line) + "\n");
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (fields) => createLogger(service, { ...base, ...fields }),
  };
}
