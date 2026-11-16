/**
 * Migration runner. Connects as the owner role, makes sure the three service roles exist
 * (passwords taken from the DATABASE_URL* env vars), then applies packages/shared/migrations/*.sql
 * in filename order, each in its own transaction, recorded in schema_migrations.
 *
 *   npm run db:migrate
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadDotEnv } from "../env";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

interface RoleSpec {
  envVar: string;
  attributes: string;
}

const ROLES: RoleSpec[] = [
  { envVar: "DATABASE_URL", attributes: "LOGIN NOBYPASSRLS" },
  { envVar: "DATABASE_URL_SYSTEM", attributes: "LOGIN BYPASSRLS" },
  { envVar: "DATABASE_URL_ADMIN", attributes: "LOGIN NOBYPASSRLS" },
];

const EXPECTED_ROLE_NAMES = ["marginly_app", "marginly_system", "marginly_admin"];

function quoteLiteral(s: string): string {
  return "'" + s.replace(/'/g, "''") + "'";
}

async function ensureRoles(client: pg.Client): Promise<void> {
  for (const [i, spec] of ROLES.entries()) {
    const raw = process.env[spec.envVar];
    if (!raw) throw new Error(`${spec.envVar} is not set`);
    const url = new URL(raw);
    const name = decodeURIComponent(url.username);
    if (name !== EXPECTED_ROLE_NAMES[i]) {
      throw new Error(`${spec.envVar} must connect as ${EXPECTED_ROLE_NAMES[i]} (got ${name}); the schema grants refer to that role name`);
    }
    const password = decodeURIComponent(url.password);
    const exists = await client.query("select 1 from pg_roles where rolname = $1", [name]);
    const verb = exists.rowCount ? "alter" : "create";
    // Role names are checked against a fixed list above; the password is a quoted literal.
    await client.query(`${verb} role ${name} with ${spec.attributes} password ${quoteLiteral(password)}`);
  }
}

export async function migrate(ownerUrl: string, log: (msg: string) => void = console.log): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    // One migrator at a time (several containers may start together).
    await client.query("select pg_advisory_lock(727274)");
    await ensureRoles(client);
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const applied = new Set((await client.query("select name from schema_migrations")).rows.map((r: { name: string }) => r.name));
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("commit");
        log(`applied ${file}`);
      } catch (err) {
        await client.query("rollback");
        throw new Error(`migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
    }
    // Partitions for the ingest accept window, so a fresh database can take events immediately.
    const back = Number(process.env.INGEST_ACCEPT_DAYS_BACK ?? 7) + 1;
    await client.query("select ensure_usage_partitions((now() at time zone 'utc')::date - $1::int, (now() at time zone 'utc')::date + 2)", [back]);
    log("migrations up to date");
  } finally {
    await client.query("select pg_advisory_unlock(727274)").catch(() => undefined);
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  loadDotEnv();
  const url = process.env.DATABASE_URL_OWNER;
  if (!url) {
    console.error("DATABASE_URL_OWNER is not set");
    process.exit(1);
  }
  migrate(url).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
