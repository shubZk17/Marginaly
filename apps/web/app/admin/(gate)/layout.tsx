import type { ReactNode } from "react";

export default function AdminGateLayout({ children }: { children: ReactNode }) {
  return (
    <main id="main" className="flex min-h-dvh items-center justify-center px-5 py-12">
      <div className="w-full max-w-sm rounded-lg border border-border bg-surface p-6">
        <p className="mb-5 flex items-center gap-2 text-[15px] font-semibold">
          <span aria-hidden="true" className="grid size-6 place-items-center rounded bg-warn text-xs font-bold text-black">M</span>
          Marginly admin
        </p>
        {children}
      </div>
    </main>
  );
}
