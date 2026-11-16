import { rows, sql } from "@marginly/shared/db/client";
import { Eye, LogOut, Megaphone } from "lucide-react";
import { cookies } from "next/headers";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { logoutAction } from "@/app/(auth)/actions";
import { ActionSelect, RangePicker, SidebarNav } from "@/components/app-shell";
import { ThemeToggle } from "@/components/client";
import { buttonClass } from "@/components/ui";
import { switchProjectAction, switchWorkspaceAction } from "@/lib/server/actions/workspace";
import { listProjects, PROJECT_COOKIE, requireSession } from "@/lib/server/auth";
import { database } from "@/lib/server/db";
import { RANGE_OPTIONS } from "@/lib/server/queries";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();
  const jar = await cookies();
  const theme = jar.get("mg_theme")?.value === "light" ? "light" : "dark";
  const projects = await listProjects();
  const currentProjectId = projects.find((p) => p.id === jar.get(PROJECT_COOKIE)?.value)?.id ?? projects[0]?.id ?? "";
  const announcements = await rows<{ id: string; message: string; level: string }>(
    database().db,
    sql`select id, message, level from announcements where active order by created_at desc limit 2`,
  );

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[224px_1fr]">
      <aside className="border-b border-border bg-surface md:sticky md:top-0 md:h-dvh md:border-b-0 md:border-r">
        <div className="flex h-14 items-center justify-between px-5 md:justify-start">
          <Link href="/app/overview" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
            <span aria-hidden="true" className="grid size-6 place-items-center rounded bg-money text-xs font-bold text-money-fg">M</span>
            Marginly
          </Link>
        </div>
        <Suspense fallback={null}><SidebarNav /></Suspense>
      </aside>

      <div className="min-w-0">
        {session.viewAs ? (
          <div role="alert" className="sticky top-0 z-30 flex flex-wrap items-center justify-center gap-3 bg-warn px-4 py-2 text-sm font-medium text-black">
            <Eye size={16} aria-hidden="true" />
            Viewing {session.workspaceName} as the customer. Read-only; every page view is audited.
            <form action="/api/view-as/exit" method="post">
              <button className="rounded border border-black/40 px-2 py-0.5 text-[13px] hover:bg-black/10">Exit</button>
            </form>
          </div>
        ) : null}
        {announcements.map((a) => (
          <div key={a.id} role="status" className={`flex items-center justify-center gap-2 px-4 py-2 text-sm ${a.level === "warning" ? "bg-warn-soft text-warn" : "bg-surface-2 text-fg"}`}>
            <Megaphone size={15} aria-hidden="true" /> {a.message}
          </div>
        ))}

        <header className="flex min-h-14 flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {session.workspaces.length > 1 ? (
              <ActionSelect label="Workspace" value={session.workspaceId} action={switchWorkspaceAction}
                options={session.workspaces.map((w) => ({ value: w.id, label: w.name }))} />
            ) : (
              <span className="text-[13px] font-medium">{session.workspaceName}</span>
            )}
            {projects.length ? (
              <ActionSelect label="Project and environment" icon="gauge" value={currentProjectId} action={switchProjectAction}
                options={projects.map((p) => ({ value: p.id, label: `${p.name} · ${p.env}` }))} />
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Suspense fallback={null}><RangePicker options={RANGE_OPTIONS} /></Suspense>
            <ThemeToggle initial={theme} />
            <span className="hidden max-w-[180px] truncate text-[13px] text-muted lg:block" title={session.email}>{session.email}</span>
            {session.viewAs ? null : (
              <form action={logoutAction}>
                <button className={buttonClass("ghost", "sm", "w-8 px-0")} aria-label="Log out"><LogOut size={16} aria-hidden="true" /></button>
              </form>
            )}
          </div>
        </header>

        <main id="main" className="mx-auto w-full max-w-6xl px-5 py-8">{children}</main>
      </div>
    </div>
  );
}
