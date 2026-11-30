"use client";

/**
 * NarrativeOutcomeBadge — waterfall top-left outcome badge.
 *
 * Switched to read from DB `outcome` (completed | errored | abandoned) and
 * query-time `lifecycleState` (live | idle | stale) so the waterfall matches
 * the sessions-list badge exactly.
 *
 * The old narrative-layer Outcome enum (green | yellow | red | running) is
 * still used internally by classifyOutcome for span coloring — that logic is
 * untouched. This badge no longer derives its label from it.
 */

import type { Outcome, LifecycleState } from "@/lib/traces-schema";

// ─── DB outcome styles (Tailwind v4: literal class strings only) ──────────────

const OUTCOME_STYLES: Record<NonNullable<Outcome>, string> = {
  completed: "bg-emerald-500/15 text-emerald-400 border-emerald-500/20",
  errored:   "bg-rose-500/15 text-rose-400 border-rose-500/20",
  abandoned: "bg-zinc-800/60 text-zinc-400 border-zinc-700",
};

const OUTCOME_LABEL: Record<NonNullable<Outcome>, string> = {
  completed: "Completed",
  errored:   "Errored",
  abandoned: "Abandoned",
};

const OUTCOME_ICON: Record<NonNullable<Outcome>, string> = {
  completed: "✓",
  errored:   "⚠",
  abandoned: "⊘",
};

// ─── Lifecycle state styles ───────────────────────────────────────────────────

const LIFECYCLE_STYLES: Record<LifecycleState, string> = {
  live:  "bg-sky-500/15 text-sky-400 border-sky-500/20",
  idle:  "bg-yellow-500/10 text-yellow-400/80 border-yellow-500/20",
  stale: "bg-zinc-800/60 text-zinc-500 border-zinc-700",
};

const LIFECYCLE_LABEL: Record<LifecycleState, string> = {
  live:  "Live",
  idle:  "Idle",
  stale: "Stale",
};

// ─── Component ────────────────────────────────────────────────────────────────

interface NarrativeOutcomeBadgeProps {
  outcome: Outcome;
  lifecycleState?: LifecycleState;
}

export function NarrativeOutcomeBadge({ outcome, lifecycleState }: NarrativeOutcomeBadgeProps) {
  const baseClass =
    "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-sm text-[10px] font-medium uppercase tracking-wider border";

  // 1. DB outcome takes precedence — guard against legacy enum values
  // (fully_achieved/mostly_achieved/partial/failed from pre-OTEL-4 rows).
  if (outcome !== null && outcome !== undefined && outcome in OUTCOME_STYLES) {
    const key = outcome as NonNullable<Outcome>;
    return (
      <span
        className={`${baseClass} ${OUTCOME_STYLES[key]}`}
        data-testid="narrative-outcome-badge"
      >
        <span aria-hidden="true">{OUTCOME_ICON[key]}</span>
        {OUTCOME_LABEL[key]}
      </span>
    );
  }

  // 2. Lifecycle state
  if (lifecycleState) {
    const isPulsing = lifecycleState === "live";
    return (
      <span
        className={`${baseClass} ${LIFECYCLE_STYLES[lifecycleState]}`}
        data-testid="narrative-outcome-badge"
      >
        {isPulsing && (
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-sky-400 pulse-dot flex-shrink-0" />
        )}
        {LIFECYCLE_LABEL[lifecycleState]}
      </span>
    );
  }

  // 3. Pending fallback
  return (
    <span
      className={`${baseClass} bg-zinc-900 text-zinc-600 border-zinc-700/60`}
      data-testid="narrative-outcome-badge"
      title="Outcome not yet written"
    >
      <span aria-hidden="true" className="text-rose-600">●</span>
      Pending
    </span>
  );
}
