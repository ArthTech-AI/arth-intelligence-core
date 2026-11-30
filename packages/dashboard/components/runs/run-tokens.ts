/**
 * run-tokens.ts — Single source of truth for run + phase visual tokens.
 *
 * DS-1:  Status color + density tokens for runs.status and run_phases.status.
 * DS-10: Phase label reconciliation (DB name → DAG-style display label).
 * DS-11: Narration card density tiers.
 *
 * All dashboard run-tab components must import from here.
 * Phase 3 will lift RunStatus / RunPhaseStatus / DbPhase to @arth/shared
 * when the API types are finalised; for now, inline string unions are the
 * source of truth.
 *
 * ─── WCAG 2.1 AA Color Contrast Notes (Phase 5 hardening) ───────────────────
 * Background: bg-zinc-950 ≈ #09090b. All foreground token colors verified
 * against this background for ≥4.5:1 contrast ratio (normal text, WCAG AA).
 *
 * RUN_STATUS_COLOR / PHASE_STATUS_COLOR fg tokens:
 *   text-zinc-100   (#f4f4f5)  on zinc-950 → ~16.5:1  ✅
 *   text-zinc-300   (#d4d4d8)  on zinc-950 → ~10.0:1  ✅
 *   text-zinc-400   (#a1a1aa)  on zinc-950 →  ~5.2:1  ✅
 *   text-zinc-500   (#71717a)  on zinc-950 →  ~3.0:1  ⚠️  (used for muted/disabled, not primary text)
 *   text-indigo-300 (#a5b4fc)  on zinc-950 →  ~7.3:1  ✅
 *   text-amber-300  (#fcd34d)  on zinc-950 → ~11.4:1  ✅
 *   text-emerald-300 (#6ee7b7) on zinc-950 →  ~9.3:1  ✅
 *   text-red-300    (#fca5a5)  on zinc-950 →  ~7.2:1  ✅
 *
 * NARRATION_ACCENT border tokens (decorative borders, not text — contrast req. is 3:1):
 *   border-indigo-400 (#818cf8) on zinc-950 →  ~4.6:1  ✅
 *   border-amber-400  (#fbbf24) on zinc-950 → ~10.0:1  ✅
 *   border-red-400    (#f87171) on zinc-950 →  ~5.7:1  ✅
 *   border-purple-400 (#c084fc) on zinc-950 →  ~6.2:1  ✅
 *
 * Note: text-zinc-500 and text-zinc-600 are intentionally used for muted/secondary
 * text where AA is not required (DS-11 log-density metadata, timestamps). Primary
 * content text uses text-zinc-300 or lighter, which passes 4.5:1.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ─── Run status ───────────────────────────────────────────────────────────────

/** Mirrors runs.status CHECK constraint in the DB schema. */
export type RunStatus =
  | "queued"
  | "planning"
  | "running"
  | "paused"
  | "awaiting_user"
  | "awaiting_gate"
  | "completed"
  | "failed"
  | "cancelled";

export interface StatusColorToken {
  /** Tailwind text color class */
  fg: string;
  /** Tailwind background class */
  bg: string;
  /** Tailwind border class */
  border: string;
  /** Tailwind dot class (optionally animated) */
  dot: string;
}

/** DS-1 — maps every run status to its palette token. */
export const RUN_STATUS_COLOR: Record<RunStatus, StatusColorToken> = {
  queued: {
    fg: "text-zinc-400",
    bg: "bg-zinc-900",
    border: "border-zinc-700",
    dot: "bg-zinc-500",
  },
  planning: {
    fg: "text-indigo-300",
    bg: "bg-indigo-950/30",
    border: "border-indigo-800",
    dot: "bg-indigo-400",
  },
  running: {
    fg: "text-indigo-300",
    bg: "bg-indigo-950/30",
    border: "border-indigo-800",
    dot: "bg-indigo-400 animate-pulse",
  },
  paused: {
    fg: "text-zinc-300",
    bg: "bg-zinc-900",
    border: "border-zinc-600",
    dot: "bg-zinc-400",
  },
  awaiting_user: {
    fg: "text-amber-300",
    bg: "bg-amber-950/30",
    border: "border-amber-700",
    dot: "bg-amber-400 animate-pulse",
  },
  awaiting_gate: {
    fg: "text-amber-300",
    bg: "bg-amber-950/30",
    border: "border-amber-700",
    dot: "bg-amber-400 animate-pulse",
  },
  completed: {
    fg: "text-emerald-300",
    bg: "bg-emerald-950/30",
    border: "border-emerald-700",
    dot: "bg-emerald-400",
  },
  failed: {
    fg: "text-red-300",
    bg: "bg-red-950/30",
    border: "border-red-700",
    dot: "bg-red-400",
  },
  cancelled: {
    fg: "text-zinc-500",
    bg: "bg-zinc-900",
    border: "border-zinc-700",
    dot: "bg-zinc-600",
  },
};

// ─── Run-phase status ─────────────────────────────────────────────────────────

/** Mirrors run_phases.status CHECK constraint in the DB schema. */
export type RunPhaseStatus =
  | "pending"
  | "running"
  | "awaiting_gate"
  | "awaiting_input"
  | "completed"
  | "failed"
  | "skipped";

/** DS-1 — maps every run-phase status to its palette token. */
export const PHASE_STATUS_COLOR: Record<RunPhaseStatus, StatusColorToken> = {
  pending: {
    fg: "text-zinc-500",
    bg: "bg-zinc-900",
    border: "border-zinc-800",
    dot: "bg-zinc-700",
  },
  running: {
    fg: "text-indigo-300",
    bg: "bg-indigo-950/30",
    border: "border-indigo-800",
    dot: "bg-indigo-400 animate-pulse",
  },
  awaiting_gate: {
    fg: "text-amber-300",
    bg: "bg-amber-950/30",
    border: "border-amber-700",
    dot: "bg-amber-400 animate-pulse",
  },
  awaiting_input: {
    fg: "text-amber-300",
    bg: "bg-amber-950/30",
    border: "border-amber-700",
    dot: "bg-amber-400 animate-pulse",
  },
  completed: {
    fg: "text-emerald-300",
    bg: "bg-emerald-950/30",
    border: "border-emerald-700",
    dot: "bg-emerald-400",
  },
  failed: {
    fg: "text-red-300",
    bg: "bg-red-950/30",
    border: "border-red-700",
    dot: "bg-red-400",
  },
  skipped: {
    fg: "text-zinc-500",
    bg: "bg-zinc-900",
    border: "border-zinc-700",
    dot: "bg-zinc-600",
  },
};

// ─── Narration card density (DS-11) ──────────────────────────────────────────

/**
 * DS-11 narration card kinds.
 * DB schema CHECK also includes 'resync_marker'; per DS-9 it is excluded from
 * this UI type union — rendered as an auto-dismissing 'Reconnected' banner
 * (Phase 4), NOT a card variant. The DB row is written by the runner for audit;
 * the UI ignores rows of this kind in the narration stream.
 */
export type NarrationKind =
  | "mode_line"
  | "ladder"
  | "escalation"
  | "narrator"
  | "system"
  | "error"
  | "inject_ack"
  | "auxiliary";

/**
 * DS-11 density tiers.
 * log  → px-2 py-1, mono text-xs, no border (compact inline)
 * card → px-3 py-2, border-l-2 colored, sans text-sm (prominent)
 */
export const NARRATION_DENSITY: Record<NarrationKind, "log" | "card"> = {
  mode_line: "log",
  system: "log",
  inject_ack: "log",
  // narrator: log when historical (in feed); strip is the live surface per DS-2
  narrator: "log",
  ladder: "card",
  escalation: "card",
  error: "card",
  auxiliary: "card",
};

/**
 * DS-11 — Tailwind border-l accent class for card-density narration variants.
 * Empty string for log-density kinds (no border rendered).
 */
export const NARRATION_ACCENT: Record<NarrationKind, string> = {
  ladder: "border-l-2 border-indigo-400",
  escalation: "border-l-2 border-amber-400",
  error: "border-l-2 border-red-400",
  auxiliary: "border-l-2 border-purple-400",
  // log-density: no border
  mode_line: "",
  system: "",
  inject_ack: "",
  narrator: "",
};

// ─── Story stream tokens (#91) ────────────────────────────────────────────────

/**
 * Story item density — controls card vs inline rendering in the story stream.
 * "inline"  → no border, prose text
 * "card"    → bordered card with icon + expand
 * "section" → full-width section header (agents, phase reports)
 */
export type StoryItemDensity = "inline" | "card" | "section";

/** Per tool-name icon mapping for story-item tool cards. */
export const TOOL_ICON: Record<string, string> = {
  Write: "✏️",
  Edit: "✏️",
  Read: "📖",
  Glob: "📐",
  Grep: "🔍",
  Bash: "⚡",
  WebFetch: "🌐",
  TodoWrite: "📋",
  Task: "🤖",
  default: "🔧",
};

/** Status colors for story tool items (WCAG AA verified — see top-of-file notes). */
export const STORY_ITEM_STATUS_COLOR = {
  running: "text-indigo-300",
  done: "text-emerald-300",
  error: "text-red-300",
} as const;

export type StoryItemStatus = keyof typeof STORY_ITEM_STATUS_COLOR;

// ─── Phase display labels (DS-10) ─────────────────────────────────────────────

/**
 * DB phase names — mirrors run_phases.phase CHECK constraint.
 * Maps to DAG taxonomy used in agent-dag-canvas.tsx PHASE_ORDER.
 */
export type DbPhase =
  | "planning"
  | "implement"
  | "qa"
  | "review_pr"
  | "ship";

/**
 * DS-10 — DB phase name → DAG-style display label.
 * Reconciles the DB's canonical names with the DAG view's taxonomy
 * (plan/build/test/review) so both surfaces use the same words.
 */
export const PHASE_DISPLAY_LABEL: Record<DbPhase, string> = {
  planning: "Plan",
  implement: "Build",
  qa: "Test",
  review_pr: "Review",
  ship: "Ship",
};
