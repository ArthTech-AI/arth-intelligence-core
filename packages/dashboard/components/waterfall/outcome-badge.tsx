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

// ─── Lifecycle state styles (no DB outcome yet) ───────────────────────────────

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

// ─── Pending fallback (outcome IS NULL, no lifecycle applies — genuine bug) ───

const PENDING_STYLE = "bg-zinc-900 text-zinc-600 border-zinc-700/60";

// ─── Component ────────────────────────────────────────────────────────────────

interface OutcomeBadgeProps {
  outcome: Outcome;
  lifecycleState?: LifecycleState;
}

export function OutcomeBadge({ outcome, lifecycleState }: OutcomeBadgeProps) {
  const baseClass =
    "inline-flex items-center gap-1 px-2 py-0.5 rounded-sm text-[10px] font-medium uppercase tracking-wider border";

  // 1. DB outcome takes precedence — but only if it's one of the new enum values.
  // Legacy rows from before this PR may carry "fully_achieved" / "mostly_achieved" /
  // "partial" / "failed" — fall through to lifecycle/Pending rather than rendering
  // an unstyled badge.
  if (outcome !== null && outcome !== undefined && outcome in OUTCOME_STYLES) {
    const key = outcome as NonNullable<Outcome>;
    return (
      <span className={`${baseClass} ${OUTCOME_STYLES[key]}`}>
        <span aria-hidden="true">{OUTCOME_ICON[key]}</span>
        {OUTCOME_LABEL[key]}
      </span>
    );
  }

  // 2. No outcome — show lifecycle state if available
  if (lifecycleState) {
    const isPulsing = lifecycleState === "live";
    return (
      <span className={`${baseClass} ${LIFECYCLE_STYLES[lifecycleState]}`}>
        {isPulsing && (
          <span
            className="inline-block h-1.5 w-1.5 rounded-full bg-sky-400 pulse-dot flex-shrink-0"
            aria-hidden="true"
          />
        )}
        {LIFECYCLE_LABEL[lifecycleState]}
      </span>
    );
  }

  // 3. Genuine pending — finalizer did not run
  return (
    <span
      className={`${baseClass} ${PENDING_STYLE}`}
      title="Outcome not yet written — finalizer did not run"
    >
      <span aria-hidden="true" className="text-rose-600">●</span>
      Pending
    </span>
  );
}
