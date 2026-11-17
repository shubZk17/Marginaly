/**
 * Create or reset a Marginly admin (the admin console has no self-signup).
 *
 *   npm run admin:create -- admin@yourco.com                 # new admin, prints a generated password once
 *   ADMIN_PASSWORD=... npm run admin:create -- admin@yourco.com
 *   npm run admin:create -- admin@yourco.com --reset          # new password + re-enroll TOTP, ends sessions
 *
 * TOTP enrollment happens on first sign-in at http://<ADMIN_HOST>/admin.
 */
import { hash } from "@node-rs/argon2";
import { randomToken } from "@marginly/shared/crypto";
import { createDatabase, rows, sql } from "@marginly/shared/db/client";
import { loadDotEnv, requireEnv } from "@marginly/shared/env";

loadDotEnv();
const [emailArg, flag] = process.argv.slice(2);
if (!emailArg || !/^[^@\s]+@[^@\s]+$/.test(emailArg) || (flag && flag !== "--reset")) {
  console.error("usage: npm run admin:create -- <email> [--reset]");
  process.exit(1);
}
const email: string = emailArg;
const password = process.env.ADMIN_PASSWORD ?? randomToken(18);
if (password.length < 12) {
  console.error("ADMIN_PASSWORD must be at least 12 characters");
  process.exit(1);
}

// The web package is CommonJS, so no top-level await.
async function main(): Promise<void> {
  const database = createDatabase(requireEnv("DATABASE_URL_ADMIN"), { max: 1, applicationName: "marginly-create-admin" });
  try {
    const passwordHash = await hash(password);
    const [existing] = await rows<{ id: string }>(database.db, sql`select id from admin_users where email = ${email.toLowerCase()}`);
    if (existing && flag !== "--reset") {
      console.error(`${email} already exists; pass --reset to set a new password and re-enroll TOTP`);
      process.exitCode = 1;
    } else {
      await database.db.transaction(async (tx) => {
        const [r] = await rows<{ id: string }>(
          tx,
          sql`insert into admin_users (email, password_hash) values (${email.toLowerCase()}, ${passwordHash})
              on conflict (email) do update set password_hash = excluded.password_hash, totp_secret = null, totp_enabled = false, disabled = false
              returning id`,
        );
        await tx.execute(sql`delete from admin_sessions where admin_id = ${r!.id}`);
        await tx.execute(sql`insert into audit_log (actor_type, actor_id, action, target) values ('system', 'create-admin', ${existing ? "admin.reset" : "admin.create"}, ${email.toLowerCase()})`);
      });
      console.log(`${existing ? "Reset" : "Created"} admin ${email}.`);
      if (!process.env.ADMIN_PASSWORD) console.log(`Password (shown once): ${password}`);
      console.log(`Sign in at http://${process.env.ADMIN_HOST ?? "admin.localhost:3000"}/admin and enroll an authenticator app.`);
    }
  } finally {
    await database.close();
  }
}

void main();
