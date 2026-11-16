import { signWebhook } from "@marginly/shared/crypto";
import { rows, sql } from "@marginly/shared/db/client";
import { safePost } from "@marginly/shared/ssrf";
import nodemailer, { type Transporter } from "nodemailer";
import type { WorkerContext } from "../context";

export interface OutboundAlert {
  id: string;
  workspaceId: string;
  projectId: string | null;
  kind: string;
  severity: string;
  title: string;
  body: Record<string, unknown>;
  createdAt: Date;
}

export interface Channel {
  id: string;
  kind: "email" | "slack" | "webhook";
  target: string;
  secret: string | null;
}

/** Delivery boundary, so tests can observe sends without a network. */
export interface Deliverer {
  deliver(channel: Channel, alert: OutboundAlert): Promise<void>;
}

let transport: Transporter | null = null;

export async function sendEmail(ctx: Pick<WorkerContext, "log">, to: string, subject: string, text: string): Promise<void> {
  const url = process.env.SMTP_URL;
  if (!url) {
    ctx.log.info("email (SMTP_URL not set, logging instead of sending)", { to, subject });
    return;
  }
  transport ??= nodemailer.createTransport(url);
  await transport.sendMail({ from: process.env.MAIL_FROM ?? "Marginly <alerts@marginly.local>", to, subject, text });
}

function appLink(): string {
  return `${process.env.APP_URL ?? "http://localhost:3000"}/app/overview`;
}

export function networkDeliverer(ctx: Pick<WorkerContext, "log">): Deliverer {
  return {
    async deliver(channel, alert) {
      if (channel.kind === "email") {
        await sendEmail(ctx, channel.target, `[Marginly] ${alert.title}`, `${alert.title}\n\nSeverity: ${alert.severity}\n${appLink()}\n`);
        return;
      }
      let payload: string;
      const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "Marginly-Alerts/0.1" };
      if (channel.kind === "slack") {
        payload = JSON.stringify({ text: `${alert.severity === "critical" ? ":rotating_light:" : ":warning:"} *${alert.title}*\n<${appLink()}|Open Marginly>` });
      } else {
        payload = JSON.stringify({
          id: alert.id, type: alert.kind, severity: alert.severity, title: alert.title, created_at: alert.createdAt.toISOString(),
          workspace_id: alert.workspaceId, project_id: alert.projectId, data: alert.body,
        });
        // Receivers verify: HMAC-SHA256(secret, "<t>.<raw body>") == v1, and reject old timestamps.
        if (channel.secret) headers["x-marginly-signature"] = signWebhook(channel.secret, payload, Math.floor(Date.now() / 1000));
        headers["x-marginly-delivery"] = alert.id;
      }
      const res = await safePost(channel.target, payload, headers, { timeoutMs: 5_000 });
      if (res.status < 200 || res.status >= 300) throw new Error(`${channel.kind} endpoint answered HTTP ${res.status}`);
    },
  };
}

const MAX_ATTEMPTS = 6;
const LEASE_SECONDS = 120;
export const COOLDOWN_MINUTES = 15;

function backoffSeconds(attempts: number): number {
  return Math.min(30 * 2 ** attempts, 3_600);
}

interface Claimed {
  outbox_id: bigint; attempts: number; delivered: Record<string, string>; workspace_id: string; alert_id: string;
  project_id: string | null; kind: string; severity: string; title: string; body: Record<string, unknown>;
  cooldown_key: string | null; created_at: Date;
}

/**
 * Drain the alert outbox.
 *  - Rows are claimed with FOR UPDATE SKIP LOCKED and a lease, so several workers can run this safely.
 *  - Per-channel delivery is recorded in `delivered`, so a retry only re-sends to channels that failed.
 *  - Cooldown: an alert whose cooldown key was notified within the last 15 minutes is suppressed.
 *  - Failures back off exponentially; after 6 attempts the row is marked dead.
 */
export async function dispatchAlerts(ctx: WorkerContext, deliverer: Deliverer = networkDeliverer(ctx), limit = 50): Promise<{ sent: number; failed: number; suppressed: number }> {
  const claimed = await rows<Claimed>(
    ctx.system.db,
    sql`with due as (
          select id from alert_outbox where status = 'pending' and next_attempt_at <= now()
           order by id limit ${limit} for update skip locked
        ), leased as (
          update alert_outbox o set next_attempt_at = now() + make_interval(secs => ${LEASE_SECONDS})
            from due where o.id = due.id returning o.id, o.attempts, o.delivered, o.workspace_id, o.alert_id
        )
        select l.id as outbox_id, l.attempts, l.delivered, l.workspace_id, a.id as alert_id, a.project_id, a.kind, a.severity,
               a.title, a.body, a.cooldown_key, a.created_at
          from leased l join alerts a on a.id = l.alert_id order by l.id`,
  );
  const out = { sent: 0, failed: 0, suppressed: 0 };

  for (const row of claimed) {
    if (row.cooldown_key) {
      const [recent] = await rows<{ n: bigint }>(
        ctx.system.db,
        sql`select count(*) as n from alert_outbox o join alerts a on a.id = o.alert_id
             where a.workspace_id = ${row.workspace_id} and a.cooldown_key = ${row.cooldown_key} and a.id <> ${row.alert_id}
               and o.status = 'sent' and o.sent_at > now() - make_interval(mins => ${COOLDOWN_MINUTES})`,
      );
      if ((recent?.n ?? 0n) > 0n) {
        await ctx.system.db.execute(sql`update alert_outbox set status = 'suppressed' where id = ${row.outbox_id}`);
        out.suppressed++;
        continue;
      }
    }

    const channels = await rows<Channel>(
      ctx.system.db,
      sql`select id, kind, target, secret from alert_channels where workspace_id = ${row.workspace_id} and enabled order by created_at`,
    );
    const alert: OutboundAlert = {
      id: row.alert_id, workspaceId: row.workspace_id, projectId: row.project_id, kind: row.kind, severity: row.severity,
      title: row.title, body: row.body, createdAt: row.created_at,
    };
    const delivered = { ...row.delivered };
    const errors: string[] = [];
    for (const channel of channels) {
      if (delivered[channel.id]) continue;
      try {
        await deliverer.deliver(channel, alert);
        delivered[channel.id] = new Date().toISOString();
        ctx.metrics.alertsDispatched.inc({ channel: channel.kind, outcome: "ok" });
      } catch (err) {
        errors.push(`${channel.kind}: ${(err as Error).message}`);
        ctx.metrics.alertsDispatched.inc({ channel: channel.kind, outcome: "error" });
      }
    }

    if (!errors.length) {
      await ctx.system.db.execute(
        sql`update alert_outbox set status = 'sent', sent_at = now(), delivered = ${JSON.stringify(delivered)}::jsonb, last_error = null
             where id = ${row.outbox_id}`,
      );
      out.sent++;
    } else {
      const attempts = row.attempts + 1;
      const dead = attempts >= MAX_ATTEMPTS;
      await ctx.system.db.execute(
        sql`update alert_outbox set attempts = ${attempts}, status = ${dead ? "dead" : "pending"},
                   next_attempt_at = now() + make_interval(secs => ${backoffSeconds(attempts)}),
                   delivered = ${JSON.stringify(delivered)}::jsonb, last_error = ${errors.join("; ").slice(0, 1000)}
             where id = ${row.outbox_id}`,
      );
      out.failed++;
      ctx.log.warn("alert delivery failed", { outbox_id: row.outbox_id, attempts, dead, errors });
    }
  }
  return out;
}
