import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";
import { getActiveRunCountAcrossProjects } from "@/lib/queries-runs";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { EDITION } from "@arth/ee-slots";
import { AdminExportButton } from "@/components/experiments/launch-tagged-session-modal";

export const metadata = {
  title: "Arth — AI Development Intelligence",
  description: "Know which AI tool works best, task by task, at what cost. Self-hosted. Free.",
};

interface NavItemProps {
  href: string;
  label: string;
  active?: boolean;
}

function NavItem({ href, label, active }: NavItemProps) {
  return (
    <Link
      href={href}
      className={`flex items-center gap-2 px-3 py-2 rounded-sm text-xs transition-all duration-150 ${
        active
          ? "bg-indigo-500/10 text-indigo-400 border border-indigo-500/20"
          : "text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800/50 border border-transparent"
      }`}
    >
      {label}
    </Link>
  );
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const orchestrateEnabled = orchestrateUiEnabled();

  // Fetch active run count for sidebar badge — only if orchestrate is on.
  // When disabled, skip the query entirely so a fresh dashboard with no
  // /runs surfaces touches the runs tables.
  let activeRunCount = 0;
  if (orchestrateEnabled) {
    try {
      activeRunCount = await getActiveRunCountAcrossProjects();
    } catch {
      // DB may be unavailable during startup — badge simply won't show
    }
  }

  return (
    <html lang="en">
      <body className="min-h-screen bg-zinc-950 font-sans">
        <div className="flex min-h-screen">
          {/* Sidebar */}
          {/* h-screen sticky top-0: constrains sidebar to viewport height so nav scrolls
              and footer is always anchored at bottom (C9 fix — no overlap at any width). */}
          <aside className="w-44 flex-shrink-0 bg-zinc-900 border-r border-zinc-800 hidden md:flex flex-col h-screen sticky top-0 overflow-hidden">
            {/* Logo */}
            <div className="px-4 py-5 border-b border-zinc-800">
              <Link href="/" className="block">
                <span className="text-sm font-semibold text-zinc-100 tracking-tight">
                  arth
                </span>
                <p className="text-[10px] text-zinc-500 mt-0.5 uppercase tracking-widest">
                  Intelligence
                </p>
              </Link>
            </div>

            {/* Navigation */}
            <nav className="flex-1 px-2 py-3 space-y-0.5 overflow-y-auto">
              {/* The 3-lens nav is ENTIRELY behind the orchestrate flag. Flag off
                  = today's exact nav (Hub + Experiments) — default product unchanged. */}
              {orchestrateEnabled ? (
                <>
                  <Link
                    href="/runs/new"
                    className="flex items-center justify-center gap-1.5 px-3 py-2 mb-2 rounded-sm text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white border border-indigo-500 transition-colors"
                    data-testid="sidebar-new-run"
                  >
                    <span aria-hidden="true">+</span>
                    <span>New Mission</span>
                  </Link>

                  {/* Lens 1 — Orchestrator. UI term is "Mission" (see vocabulary.md);
                      code identifiers, /runs routes, and DB tables keep "run". */}
                  <p className="px-3 py-1 text-[11px] text-zinc-500 uppercase tracking-widest">Orchestrator</p>
                  <Link
                    href="/runs"
                    className="flex items-center justify-between px-3 py-2 rounded-sm text-xs transition-all duration-150 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800/50 border border-transparent"
                    aria-label={activeRunCount > 0 ? `Missions — ${activeRunCount} active` : "Missions"}
                  >
                    <span>Missions</span>
                    {activeRunCount > 0 && (
                      <span className="h-2 w-2 rounded-full bg-indigo-400 animate-pulse flex-shrink-0" aria-hidden="true" data-testid="runs-active-badge" />
                    )}
                  </Link>

                  {/* Lens 2 — Observability (the session list; `/` is the cross-lens summary).
                      Group order + item names mirror the Hub modules: the nav item is
                      named for the object (Sessions), not the group. */}
                  <p className="px-3 pt-3 pb-1 text-[11px] text-zinc-500 uppercase tracking-widest">Observability</p>
                  <NavItem href="/traces" label="Sessions" />
                  <NavItem href="/experiments" label="Experiments" />
                  <NavItem href="/evaluations" label="Evaluation Evidence" />

                  {/* Lens 3 — Knowledge */}
                  <p className="px-3 pt-3 pb-1 text-[11px] text-zinc-500 uppercase tracking-widest">Knowledge</p>
                  <NavItem href="/knowledge" label="Projects" />
                </>
              ) : (
                <>
                  {/* Default (flag off) — unchanged from today */}
                  <p className="px-3 py-1 text-[11px] text-zinc-500 uppercase tracking-widest">Navigation</p>
                  <NavItem href="/" label="Hub" />
                  <NavItem href="/experiments" label="Experiments" />
                  <NavItem href="/evaluations" label="Evaluation Evidence" />
                </>
              )}

              {/* Diagnostic bundle — moved up from footer per UX */}
              <div className="pt-2 mt-2 border-t border-zinc-800/50">
                <AdminExportButton className="w-full" />
              </div>
            </nav>

            {/* Footer */}
            <div className="flex-shrink-0 px-4 py-3 border-t border-zinc-800 space-y-2">
              <div className="flex items-center gap-2">
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-500 pulse-dot" />
                <span className="text-[10px] text-zinc-500 uppercase">
                  Online
                </span>
              </div>
              <p className="font-mono text-[10px] text-zinc-600">v0.2.0</p>
              {/* Plain text, no link: zinc-400 on zinc-900 is ~7:1 (WCAG AA needs 4.5:1). */}
              <p className="text-[10px] text-zinc-400" data-testid="sidebar-edition">
                {EDITION.edition} edition
              </p>
            </div>
          </aside>

          {/* Main content (with mobile top bar — the sidebar is desktop-only) */}
          <div className="flex-1 min-w-0 flex flex-col">
            <header className="md:hidden sticky top-0 z-40 bg-zinc-900 border-b border-zinc-800 px-4 py-3 flex items-center gap-4 overflow-x-auto">
              <Link href="/" className="text-sm font-semibold text-zinc-100 tracking-tight flex-shrink-0">
                arth
              </Link>
              {/* Plain div (not <nav>) so e2e `nav` locators stay unambiguous */}
              <div className="flex items-center gap-1 text-xs">
                {orchestrateEnabled ? (
                  <>
                    <Link href="/runs" className="px-2 py-1 rounded-sm text-zinc-400 hover:text-zinc-200 whitespace-nowrap">Missions</Link>
                    <Link href="/traces" className="px-2 py-1 rounded-sm text-zinc-400 hover:text-zinc-200 whitespace-nowrap">Sessions</Link>
                    <Link href="/knowledge" className="px-2 py-1 rounded-sm text-zinc-400 hover:text-zinc-200 whitespace-nowrap">Projects</Link>
                    <Link href="/experiments" className="px-2 py-1 rounded-sm text-zinc-400 hover:text-zinc-200 whitespace-nowrap">Experiments</Link>
                    <Link href="/runs/new" className="px-2 py-1 rounded-sm text-indigo-400 hover:text-indigo-300 font-medium whitespace-nowrap">+ New Mission</Link>
                  </>
                ) : (
                  <>
                    <Link href="/" className="px-2 py-1 rounded-sm text-zinc-400 hover:text-zinc-200 whitespace-nowrap">Hub</Link>
                    <Link href="/experiments" className="px-2 py-1 rounded-sm text-zinc-400 hover:text-zinc-200 whitespace-nowrap">Experiments</Link>
                  </>
                )}
              </div>
            </header>
            <main className="flex-1 overflow-auto">
              {children}
            </main>
          </div>
        </div>
      </body>
    </html>
  );
}
