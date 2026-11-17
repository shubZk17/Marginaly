import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { adminLogoutAction } from "@/lib/server/actions/admin";
import { requireAdmin } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: { default: "Admin", template: "%s · Marginly admin" }, robots: { index: false } };

const NAV = [
  { href: "/admin", label: "Platform" },
  { href: "/admin/workspaces", label: "Workspaces" },
  { href: "/admin/abuse", label: "Abuse" },
  { href: "/admin/prices", label: "Prices" },
  { href: "/admin/settings", label: "Flags & banner" },
  { href: "/admin/audit", label: "Audit log" },
];

export default async function AdminConsoleLayout({ children }: { children: ReactNode }) {
  const admin = await requireAdmin();
  return (
    <div className="min-h-dvh">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-5 py-3">
          <Link href="/admin" className="flex items-center gap-2 text-[15px] font-semibold">
            <span aria-hidden="true" className="grid size-6 place-items-center rounded bg-warn text-xs font-bold text-black">M</span>
            Marginly admin
          </Link>
          <nav aria-label="Admin" className="flex flex-wrap gap-4 text-sm">
            {NAV.map((n) => <Link key={n.href} href={n.href} className="text-muted hover:text-fg">{n.label}</Link>)}
          </nav>
          <form action={adminLogoutAction} className="ml-auto flex items-center gap-3 text-sm text-muted">
            <span>{admin.email}</span>
            <button className="underline underline-offset-4 hover:text-fg">Sign out</button>
          </form>
        </div>
      </header>
      <main id="main" className="mx-auto max-w-7xl px-5 py-6">{children}</main>
    </div>
  );
}
