/**
 * OnboardingEmpty — warm welcome block shown when all three lenses are empty.
 *
 * Displayed on fresh installs: no sessions, no runs, no calibrated projects.
 * Server component — no client-side state needed.
 *
 * Guides the user to /otel-setup to connect their first Claude Code session.
 */

import Link from "next/link";

export function OnboardingEmpty() {
  return (
    <div className="flex flex-col items-center justify-center py-20 space-y-5 text-center">
      {/* Icon placeholder */}
      <div className="w-14 h-14 rounded-full bg-zinc-950 border border-zinc-800 flex items-center justify-center">
        <span className="text-zinc-500 text-2xl select-none" aria-hidden="true">⊙</span>
      </div>

      {/* Welcome copy */}
      <div className="space-y-2 max-w-sm">
        <p className="text-sm font-semibold text-zinc-300">Welcome to Arth Intelligence</p>
        <p className="text-xs text-zinc-500 leading-relaxed">
          No sessions, runs, or calibrated projects yet. Connect your first Claude Code
          session to start tracking AI development activity.
        </p>
      </div>

      {/* CTA */}
      <Link
        href="/otel-setup"
        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-sm text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500/50"
      >
        Set up OTel
        <span aria-hidden="true">→</span>
      </Link>

      {/* Secondary note */}
      <p className="text-[10px] text-zinc-600 max-w-xs">
        Or run any Claude Code session with{" "}
        <code className="font-mono text-indigo-400">OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319</code>{" "}
        to capture the first one automatically.
      </p>
    </div>
  );
}
