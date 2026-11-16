import Link from "next/link";
import type { ReactNode } from "react";

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="mx-auto flex h-14 w-full max-w-6xl items-center px-5">
        <Link href="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
          <span aria-hidden="true" className="grid size-6 place-items-center rounded bg-money text-xs font-bold text-money-fg">M</span>
          Marginly
        </Link>
      </header>
      <main id="main" className="flex flex-1 items-center px-5 pb-24 pt-8">{children}</main>
    </div>
  );
}
