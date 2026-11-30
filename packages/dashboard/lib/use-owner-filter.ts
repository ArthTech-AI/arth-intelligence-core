/**
 * use-owner-filter.ts
 *
 * Phase 3.5 — shared filter selector/store stub.
 *
 * Provides the owner-bucket selection state that is shared between the
 * cross-tab, DAG canvas, and trace story. Phase 3.5 delivers the READ-ONLY
 * cross-tab; the filter chips (US-9) that mutate this state are added in
 * Phase 5 when the DAG canvas and trace story consume it.
 *
 * Architecture decision (from plan §Phase 3.5 / §Phase 5 §US-9):
 *   - No external store library (Zustand, Jotai, etc.) — no precedent in this
 *     codebase (confirmed: grep found nothing). State is lifted via useState
 *     into the nearest shared ancestor (SessionViewToggle wraps both the DAG
 *     and the Story tabs) and threaded as props, matching the existing
 *     pendingNodeId pattern in session-view-toggle.tsx.
 *   - This file exports the types + the initialState factory so Phase 5 can
 *     wire the real chips without touching the component's internal logic.
 *
 * STUB NOTE: The hook body in Phase 3.5 is a no-op (always null = no filter
 * active). Phase 5 replaces the null with the union-of-selected-buckets from
 * the chip bar and adds the SSE-stable dimming callbacks.
 */

"use client";

import { useState, useCallback } from "react";
import type { OwnerBucket } from "./queries-cost-rollup";

// ─── Public types ─────────────────────────────────────────────────────────────

/**
 * The set of currently-selected owner buckets.
 * null = "all selected" (no filter active — show everything at full opacity).
 * An empty Set means no owner is selected (degenerate; UI should treat as null).
 */
export type OwnerFilterState = Set<OwnerBucket> | null;

/**
 * The full owner filter context surfaced from useOwnerFilter().
 */
export interface OwnerFilterContext {
  /** Currently-selected owner buckets, or null when no filter is active. */
  selected: OwnerFilterState;
  /**
   * Toggle a single owner bucket in/out of the selection.
   * Phase 5 wires this to the chip bar's onClick handlers.
   */
  toggle: (bucket: OwnerBucket) => void;
  /** Clear the filter — select all (equivalent to setting selected = null). */
  clearAll: () => void;
  /**
   * Returns true when a node with the given owner_bucket should be dimmed
   * (filter is active and this bucket is NOT selected).
   *
   * Phase 3.5: always returns false (no chips, no dimming).
   * Phase 5: uses selected to drive opacity in AgentDagCanvas.flowNodes
   * and the trace story row render.
   */
  isDimmed: (bucket: OwnerBucket | null | undefined) => boolean;
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

/**
 * Shared owner-filter selector stub (Phase 3.5 — no-op).
 *
 * Usage:
 *   const filter = useOwnerFilter();
 *   // pass filter.isDimmed to DAG canvas, trace story (Phase 5)
 *   // pass filter.toggle + filter.selected to filter chip bar (Phase 5)
 *
 * To promote to a real store in Phase 5, replace the useState body and update
 * the callbacks — the types and the surface area stay identical.
 */
export function useOwnerFilter(): OwnerFilterContext {
  // Phase 3.5: selected is always null (all owners shown).
  // Phase 5: replace with Set<OwnerBucket> toggle logic.
  const [selected, setSelected] = useState<OwnerFilterState>(null);

  const toggle = useCallback((bucket: OwnerBucket) => {
    setSelected((prev) => {
      if (prev === null) {
        // First chip click: activate filter with only this bucket
        return new Set([bucket]);
      }
      const next = new Set(prev);
      if (next.has(bucket)) {
        next.delete(bucket);
        return next.size === 0 ? null : next;
      }
      next.add(bucket);
      return next;
    });
  }, []);

  const clearAll = useCallback(() => {
    setSelected(null);
  }, []);

  const isDimmed = useCallback(
    (bucket: OwnerBucket | null | undefined): boolean => {
      // Phase 3.5: no filter is ever active → nothing is dimmed.
      if (selected === null) return false;
      if (bucket === null || bucket === undefined) return false;
      return !selected.has(bucket);
    },
    [selected],
  );

  return { selected, toggle, clearAll, isDimmed };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Short display label for an owner bucket.
 * Used by filter chips (compact) and DAG node badges.
 */
export const OWNER_BUCKET_LABEL: Record<OwnerBucket, string> = {
  TK: "Toolkit",
  CC: "Claude Code",
  "3P": "3rd Party",
  UC: "Your agents",
  DC: "Direct",
  "?": "Unattributed",
};

/**
 * Full display label for an owner bucket.
 * Used in cross-tab row headers, legend, and session narrative where the
 * extra context ("Direct conversation" vs. just "Direct") matters for clarity.
 */
export const OWNER_BUCKET_FULL_LABEL: Record<OwnerBucket, string> = {
  TK: "Arth Toolkit",
  CC: "Claude Code (native)",
  "3P": "3rd Party",
  UC: "Your agents",
  DC: "Direct conversation",
  "?": "Unattributed",
};

/**
 * One-line tooltip text for each owner bucket.
 * Shown in cross-tab row headers and legend items.
 */
export const OWNER_BUCKET_TOOLTIP: Record<OwnerBucket, string> = {
  TK: "Cost from the Arth toolkit's skills and agents.",
  CC: "Cost from Claude Code's native, built-in tools and commands (Read, Bash, /compact, …).",
  "3P": "Cost from third-party / community plugins (Codex, Gemini, Cursor, etc.).",
  UC: "Cost from your own custom agents (.claude/agents).",
  DC: "Turns where you prompted Claude directly — no toolkit skill or agent involved.",
  "?": "Turns that could not be attributed to any owner. Included in the session total; attribution runs forward-only.",
};

/**
 * Short abbreviation used in the cross-tab cell headers.
 * @deprecated Use OWNER_BUCKET_LABEL instead (same values, kept for compatibility).
 */
export const OWNER_BUCKET_SHORT: Record<OwnerBucket, string> = {
  TK: "Toolkit",
  CC: "Claude Code",
  "3P": "3rd Party",
  UC: "Your agents",
  DC: "Direct",
  "?": "Unattributed",
};

/**
 * Deuteranopia-safe Tailwind class sets for each owner bucket.
 * Color + shape + text redundancy — model is NEVER the color channel (plan §SC-9).
 *
 * Phase 5 uses these for filter chips and DAG node badges.
 * Phase 3.5 uses them for the cross-tab row header badges.
 */
export const OWNER_BUCKET_STYLE: Record<
  OwnerBucket,
  { badge: string; ring: string; icon: string }
> = {
  TK: {
    badge: "text-blue-300 bg-blue-500/10 border-blue-500/25",
    ring:  "ring-blue-500/40",
    icon:  "■",   // filled square — shape anchor for TK
  },
  CC: {
    badge: "text-violet-300 bg-violet-500/10 border-violet-500/25",
    ring:  "ring-violet-500/40",
    icon:  "▲",   // triangle
  },
  "3P": {
    badge: "text-amber-300 bg-amber-500/10 border-amber-500/25",
    ring:  "ring-amber-500/40",
    icon:  "◆",   // diamond
  },
  UC: {
    badge: "text-cyan-300 bg-cyan-500/10 border-cyan-500/25",
    ring:  "ring-cyan-500/40",
    icon:  "●",   // circle
  },
  DC: {
    badge: "text-green-300 bg-green-500/10 border-green-500/25",
    ring:  "ring-green-500/40",
    icon:  "▶",   // right-pointing triangle — direct/user-driven
  },
  "?": {
    badge: "text-zinc-400 bg-zinc-800 border-zinc-700 border-dashed",
    ring:  "ring-zinc-600/40",
    icon:  "○",   // open circle — visually absent/unknown
  },
};
