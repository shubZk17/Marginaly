import { formatUsd } from "@marginly/shared";
import { AlertTriangle, BellRing, CircleAlert, Info, Tag } from "lucide-react";
import Link from "next/link";
import { relativeTime, share } from "@/lib/format";
import type { AlertRow } from "@/lib/server/queries";
import { Badge, Banner, LinkButton } from "./ui";

/** Shown wherever spend is displayed: how much of it cannot be attributed to a user. */
export function UntaggedBanner({ untagged, total }: { untagged: bigint; total: bigint }) {
  if (untagged <= 0n || total <= 0n) return null;
  return (
    <Banner tone="warn" icon={<Tag size={16} className="text-warn" aria-hidden="true" />}
      action={<LinkButton href="/app/connections" size="sm">See how to tag requests</LinkButton>}>
      <strong className="num font-semibold">{formatUsd(untagged)}</strong> of spend ({share(untagged, total)}) has no <code>user_id</code>, so it cannot be
      attributed to a customer or capped per user.
    </Banner>
  );
}

export function UnpricedBanner({ unpriced }: { unpriced: bigint }) {
  if (unpriced <= 0n) return null;
  return (
    <Banner tone="warn" icon={<CircleAlert size={16} className="text-warn" aria-hidden="true" />}>
      <strong className="num font-semibold">{unpriced.toLocaleString("en-US")}</strong> requests used a model with no price on file. Their cost is{" "}
      <strong className="font-semibold">not included</strong> in the totals below (unpriced is never counted as $0). It is backfilled automatically once a price is added.
    </Banner>
  );
}

const SEVERITY = {
  critical: { tone: "danger" as const, icon: AlertTriangle, label: "Critical" },
  warning: { tone: "warn" as const, icon: BellRing, label: "Warning" },
  info: { tone: "info" as const, icon: Info, label: "Info" },
};

export function AlertFeed({ alerts }: { alerts: AlertRow[] }) {
  if (!alerts.length) {
    return (
      <p className="px-5 py-6 text-sm text-muted">
        No alerts yet. <Link href="/app/budgets" className="text-fg underline underline-offset-4">Create a budget</Link> to be told when a customer nears a limit.
      </p>
    );
  }
  return (
    <ul className="divide-y divide-border/60">
      {alerts.map((a) => {
        const s = SEVERITY[a.severity] ?? SEVERITY.info;
        return (
          <li key={a.id} className="flex items-start gap-3 px-5 py-3">
            <Badge tone={s.tone}><s.icon size={12} aria-hidden="true" /> {s.label}</Badge>
            <p className="min-w-0 flex-1 text-sm">{a.title}</p>
            <time className="num shrink-0 text-xs text-muted" dateTime={a.created_at.toISOString()}>{relativeTime(a.created_at)}</time>
          </li>
        );
      })}
    </ul>
  );
}
