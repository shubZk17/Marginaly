import { ArrowRight, Eye, Plug, ShieldCheck } from "lucide-react";
import { cookies } from "next/headers";
import Link from "next/link";
import { CostTicker, ThemeToggle } from "@/components/client";
import { DemoDashboard } from "@/components/demo-dashboard";
import { LinkButton } from "@/components/ui";
import { getSession } from "@/lib/server/auth";

const STEPS = [
  {
    icon: Plug,
    title: "Connect",
    body: "Wrap your OpenAI, Anthropic or Gemini client with one line, or point it at the Marginly gateway. Tag each request with user, org and feature.",
    detail: "marginly.wrapOpenAI(new OpenAI())",
  },
  {
    icon: Eye,
    title: "See",
    body: "Spend per customer, per feature and per plan, minutes after you ship. Add what each customer pays and get true gross margin, loss-makers first.",
    detail: "ada@acme.com · $412.80 cost · $29 revenue",
  },
  {
    icon: ShieldCheck,
    title: "Protect",
    body: "Per-user budgets with soft alerts at 50, 80 and 100% and hard caps that stop the call. A runaway-loop detector catches the agent that will not quit.",
    detail: "Each user · $25 / day · hard cap",
  },
];

export default async function MarketingPage() {
  const [session, jar] = [await getSession(), await cookies()];
  const theme = jar.get("mg_theme")?.value === "light" ? "light" : "dark";
  return (
    <>
      <header className="sticky top-0 z-20 border-b border-border/70 bg-bg/85 backdrop-blur">
        <nav aria-label="Main" className="mx-auto flex h-14 max-w-6xl items-center justify-between px-5">
          <Link href="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
            <span aria-hidden="true" className="grid size-6 place-items-center rounded bg-money text-xs font-bold text-money-fg">M</span>
            Marginly
          </Link>
          <div className="flex items-center gap-1 sm:gap-2">
            <a href="#demo" className="hidden rounded px-3 py-1.5 text-sm text-muted hover:text-fg sm:block">Demo</a>
            <a href="#pricing" className="hidden rounded px-3 py-1.5 text-sm text-muted hover:text-fg sm:block">Pricing</a>
            <ThemeToggle initial={theme} />
            {session ? (
              <LinkButton href="/app/overview" variant="primary" size="sm">Open dashboard</LinkButton>
            ) : (
              <>
                <LinkButton href="/login" variant="ghost" size="sm">Log in</LinkButton>
                <LinkButton href="/signup" variant="primary" size="sm">Start free</LinkButton>
              </>
            )}
          </div>
        </nav>
      </header>

      <main id="main">
        <section className="mx-auto max-w-6xl px-5 pb-16 pt-16 sm:pt-24">
          <div className="grid items-center gap-12 lg:grid-cols-[1.1fr_0.9fr]">
            <div className="rise">
              <p className="mb-4 inline-flex items-center gap-2 rounded-full border border-border bg-surface px-3 py-1 text-[13px] text-muted">
                <span className="size-1.5 rounded-full bg-money" aria-hidden="true" /> Free at launch · OpenAI, Anthropic, Gemini
              </p>
              <h1 className="text-4xl font-semibold leading-[1.08] tracking-tight sm:text-[56px]">
                Know who costs you money.
                <span className="block text-money">Stop them before the invoice.</span>
              </h1>
              <p className="mt-5 max-w-xl text-[17px] leading-relaxed text-muted">
                Marginly shows your LLM spend per customer and per feature, caps it per user before it becomes a surprise bill, and tells you the
                real gross margin of every plan you sell.
              </p>
              <div className="mt-8 flex flex-wrap items-center gap-3">
                <LinkButton href="/signup" variant="primary" size="lg">
                  Start free <ArrowRight size={16} aria-hidden="true" />
                </LinkButton>
                <LinkButton href="#demo" variant="secondary" size="lg">Try the live demo</LinkButton>
              </div>
              <p className="mt-4 text-[13px] text-muted">No card. Ten-minute setup. We never store prompts or responses.</p>
            </div>

            <div className="rise rounded-xl border border-border bg-surface p-6 shadow-2xl shadow-black/20" style={{ animationDelay: "80ms" }}>
              <p className="text-[13px] text-muted">Your LLM bill this month, right now</p>
              <p className="mt-2 text-[44px] font-semibold leading-none tracking-tight text-money sm:text-[52px]">
                <CostTicker />
              </p>
              <p className="mt-2 text-[13px] text-muted">Illustrative ticker. Most teams only see this number when the invoice arrives.</p>
              <dl className="mt-6 space-y-3 border-t border-border pt-5 text-sm">
                {[
                  ["Which customer drove it?", "alan@example.com · 41%"],
                  ["Which feature?", "agent-research · 58%"],
                  ["Who is losing you money?", "2 customers on Pro"],
                ].map(([q, a]) => (
                  <div key={q} className="flex items-baseline justify-between gap-4">
                    <dt className="text-muted">{q}</dt>
                    <dd className="num text-right font-medium">{a}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </section>

        <section aria-labelledby="how" className="border-y border-border bg-surface/40">
          <div className="mx-auto max-w-6xl px-5 py-16">
            <h2 id="how" className="text-2xl font-semibold tracking-tight">Three steps from blind to in control</h2>
            <ol className="mt-8 grid gap-5 md:grid-cols-3">
              {STEPS.map((s, i) => (
                <li key={s.title} className="rounded-lg border border-border bg-surface p-6">
                  <div className="flex items-center gap-3">
                    <span className="grid size-9 place-items-center rounded-md bg-money-soft text-money"><s.icon size={18} aria-hidden="true" /></span>
                    <h3 className="text-base font-semibold"><span className="num text-muted">{i + 1}.</span> {s.title}</h3>
                  </div>
                  <p className="mt-3 text-sm leading-relaxed text-muted">{s.body}</p>
                  <p className="num mt-4 overflow-x-auto rounded-md border border-border bg-bg px-3 py-2 font-mono text-[13px]">{s.detail}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="demo" aria-labelledby="demo-title" className="mx-auto max-w-6xl scroll-mt-16 px-5 py-16">
          <h2 id="demo-title" className="text-2xl font-semibold tracking-tight">See it with sample data</h2>
          <p className="mt-2 max-w-2xl text-muted">
            This is the real dashboard on made-up numbers. Change the range, then drag the cap to see who a hard limit would have stopped.
          </p>
          <div className="mt-8"><DemoDashboard /></div>
        </section>

        <section id="pricing" aria-labelledby="pricing-title" className="scroll-mt-16 border-t border-border bg-surface/40">
          <div className="mx-auto grid max-w-6xl gap-8 px-5 py-16 md:grid-cols-2">
            <div>
              <h2 id="pricing-title" className="text-2xl font-semibold tracking-tight">Free at launch</h2>
              <p className="mt-2 max-w-md text-muted">
                Everything is free while we are in early access: no card, no payment flow. Paid plans will add longer retention and higher volume;
                early users keep a generous free tier.
              </p>
              <LinkButton href="/signup" variant="primary" size="lg" className="mt-6">Create your workspace</LinkButton>
            </div>
            <ul className="space-y-3 text-sm">
              {[
                "1,000,000 events per month",
                "Unlimited users, orgs and features",
                "Per-user budgets with soft and hard caps",
                "Margins per customer and per plan",
                "Email, Slack and signed webhook alerts",
                "30 days of raw event retention",
              ].map((f) => (
                <li key={f} className="flex items-center gap-3 rounded-md border border-border bg-surface px-4 py-3">
                  <ShieldCheck size={16} className="shrink-0 text-money" aria-hidden="true" /> {f}
                </li>
              ))}
            </ul>
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-8 text-[13px] text-muted">
          <p>© {new Date().getUTCFullYear()} Marginly. Metadata only: prompts and responses never leave your app.</p>
          <nav aria-label="Footer" className="flex gap-5">
            <a href="#demo" className="hover:text-fg">Demo</a>
            <a href="#pricing" className="hover:text-fg">Pricing</a>
            <Link href="/login" className="hover:text-fg">Log in</Link>
            <Link href="/signup" className="hover:text-fg">Sign up</Link>
          </nav>
        </div>
      </footer>
    </>
  );
}
