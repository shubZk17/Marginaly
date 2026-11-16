import { sql, type SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

// int8 -> bigint (money and counts are never floats); date -> "YYYY-MM-DD" string (no timezone shifts).
pg.types.setTypeParser(20, (v) => BigInt(v));
pg.types.setTypeParser(1082, (v) => v);

export type Schema = typeof schema;
export type Db = NodePgDatabase<Schema>;
/** A drizzle handle bound to one transaction. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface Database {
  pool: pg.Pool;
  /** Raw handle. For the app role this sees NO tenant rows unless used inside withWorkspace/withUser. */
  db: Db;
  /**
   * Run `fn` in a transaction scoped to one workspace. This is the only way the app role can
   * read or write tenant rows: RLS compares every row's workspace_id with this setting.
   */
  withWorkspace<T>(workspaceId: string, fn: (tx: Tx) => Promise<T>, userId?: string): Promise<T>;
  /** Transaction with only a user identity: can list the user's own memberships/workspaces, nothing else. */
  withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s);
}

export function createDatabase(connectionString: string, opts: { max?: number; applicationName?: string } = {}): Database {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? "marginly",
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  // Idle-client errors (e.g. Postgres restart) must not crash the process.
  pool.on("error", () => undefined);
  const db = drizzle(pool, { schema });

  return {
    pool,
    db,
    withWorkspace(workspaceId, fn, userId) {
      if (!isUuid(workspaceId)) throw new Error("withWorkspace: workspaceId must be a uuid");
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('app.workspace_id', ${workspaceId}, true), set_config('app.user_id', ${userId ?? ""}, true)`,
        );
        return fn(tx);
      });
    },
    withUser(userId, fn) {
      if (!isUuid(userId)) throw new Error("withUser: userId must be a uuid");
      return db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', '', true), set_config('app.user_id', ${userId}, true)`);
        return fn(tx);
      });
    },
    close: () => pool.end(),
  };
}

/** Typed helper for raw SQL: `rows<{ n: bigint }>(tx, sql\`select ...\`)`. */
export async function rows<T>(tx: Pick<Db, "execute">, query: SQL): Promise<T[]> {
  const res = await tx.execute(query);
  // Drizzle's node-postgres driver hands timestamps back as strings for raw queries; restore Dates.
  const timeCols = res.fields.filter((f) => f.dataTypeID === 1184 || f.dataTypeID === 1114).map((f) => f.name);
  if (timeCols.length) {
    for (const row of res.rows as Record<string, unknown>[]) {
      for (const col of timeCols) {
        const v = row[col];
        if (typeof v === "string") row[col] = new Date(v.includes("T") ? v : v.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
      }
    }
  }
  return res.rows as T[];
}

export { schema, sql };
