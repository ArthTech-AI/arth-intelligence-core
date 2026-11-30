/**
 * phase-progress.tsx — 5-step phase rail with status badges and click-to-expand.
 *
 * DS-5:  Multiple iterations of the same phase are shown as adjacent rows in
 *        the phase list (retry rendered as separate phase_idx rows). No in-place
 *        retry rows within this component — that is v1.1 work.
 * DS-10: Phase labels from PHASE_DISPLAY_LABEL (DB name → display label).
 */

"use client";

import { useEffect, useState } from "react";
import {
  PHASE_STATUS_COLOR,
  PHASE_DISPLAY_LABEL,
  type RunPhaseStatus,
  type DbPhase,
} from "./run-tokens";
import { formatCost } from "@/lib/format-currency";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PhaseRow {
  id: string;
  phase: string;
  phaseIdx: number;
  status: RunPhaseStatus;
  gateType?: string | null;
  gateState?: string | null;
  sessionId?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  costUsd?: number | null;
  summary?: string | null;
}

interface PhaseProgressProps {
  phases: PhaseRow[];
  currentPhaseId?: string | null;
  /** Called when user clicks a phase row (expand/contract) */
  onPhaseClick?: (phaseId: string) => void;
  /** IDs of phases currently expanded */
  expandedPhaseIds?: Set<string>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(startedAt: string | null | undefined, endedAt: string | null | undefined): string {
  if (!startedAt) return "";
  const start = new Date(startedAt).getTime();
  const end = endedAt ? new Date(endedAt).getTime() : Date.now();
  const ms = end - start;
  if (ms < 0) return "";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function isDbPhase(s: string): s is DbPhase {
  return ["planning", "implement", "qa", "review_pr", "ship"].includes(s);
}

function displayLabel(phase: string): string {
  if (isDbPhase(phase)) return PHASE_DISPLAY_LABEL[phase];
  return phase;
}

function StatusGlyph({ status }: { status: RunPhaseStatus }) {
  const token = PHASE_STATUS_COLOR[status];

  return (
    <span
      className={`inline-flex h-2 w-2 rounded-full flex-shrink-0 ${token.dot}`}
      aria-hidden="true"
    />
  );
}

function GateBadge({ gateType, gateState }: { gateType: string | null | undefined; gateState: string | null | undefined }) {
  if (!gateType || !gateState) return null;
  if (gateState === "requested") {
    return (
      <span className="text-xs px-1.5 py-0.5 rounded-sm bg-amber-950/30 border border-amber-700 text-amber-300">
        {gateType === "plan_approval" ? "Needs approval" : "Needs confirmation"}
      </span>
    );
  }
  if (gateState === "approved") {
    return (
      <span className="text-xs px-1.5 py-0.5 rounded-sm bg-emerald-950/30 border border-emerald-700 text-emerald-300">
        Approved
      </span>
    );
  }
  if (gateState === "rejected") {
    return (
      <span className="text-xs px-1.5 py-0.5 rounded-sm bg-red-950/30 border border-red-700 text-red-300">
        Rejected
      </span>
    );
  }
  return null;
}

// ─── Phase row ────────────────────────────────────────────────────────────────

function PhaseItem({
  phase,
  isCurrent,
  isExpanded,
  onClick,
}: {
  phase: PhaseRow;
  isCurrent: boolean;
  isExpanded: boolean;
  onClick: () => void;
}) {
  const token = PHASE_STATUS_COLOR[phase.status];
  // For terminal phases (endedAt present) the duration is deterministic — same
  // on server and client. For ongoing phases (endedAt null) it depends on
  // Date.now() and would mismatch between server and client renders. We render
  // duration only after mount for ongoing phases to avoid hydration errors.
  const isOngoing = !phase.endedAt && !!phase.startedAt;
  // For ongoing phases we need a state to (a) render nothing on first SSR/
  // hydration pass and (b) re-render every second for a live ticker.
  const [tick, setTick] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
    if (!isOngoing) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [isOngoing]);
  // Reference tick so the linter knows it's used (the interval drives re-render)
  void tick;
  // First server render and first client render both produce empty for ongoing
  // phases — avoids the Date.now() hydration mismatch. Terminal phases render
  // their fixed duration on every pass.
  const duration =
    isOngoing && !hydrated ? "" : formatDuration(phase.startedAt, phase.endedAt);
  const label = displayLabel(phase.phase);

  // Retry label (DS-5 — phase_idx continuation means adjacent rows, not in-place retry)
  const retryLabel = phase.phaseIdx > 4 ? ` (retry ${phase.phaseIdx - 4})` : "";

  return (
    <div
      className={`border rounded-sm overflow-hidden transition-colors ${
        isCurrent ? `${token.border} ${token.bg}` : "border-zinc-800 bg-zinc-900"
      }`}
    >
      <button
        type="button"
        className={`w-full flex items-center gap-3 px-3 py-2 text-left focus-visible:outline focus-visible:outline-indigo-500`}
        onClick={onClick}
        aria-expanded={isExpanded}
        aria-label={`${label} phase — ${phase.status}`}
        data-testid={`phase-item-${phase.phase}`}
      >
        <StatusGlyph status={phase.status} />

        <span className={`text-sm font-medium flex-1 ${isCurrent ? token.fg : "text-zinc-300"}`}>
          {label}{retryLabel}
        </span>

        {phase.gateType && (
          <GateBadge gateType={phase.gateType} gateState={phase.gateState} />
        )}

        {duration && (
          <span className="text-xs text-zinc-500 font-mono ml-2">{duration}</span>
        )}

        {phase.costUsd != null && phase.costUsd > 0 && (
          <span className="text-xs text-zinc-600 font-mono">{formatCost(phase.costUsd)}</span>
        )}

        <span className={`text-xs font-mono flex-shrink-0 ${token.fg}`}>
          {phase.status}
        </span>

        <span className="text-xs text-zinc-600 ml-1" aria-hidden="true">
          {isExpanded ? "▲" : "▼"}
        </span>
      </button>

      {isExpanded && (phase.summary || phase.sessionId) && (
        <div className="px-3 pb-3 pt-1 border-t border-zinc-800">
          {phase.summary && (
            <p className="text-xs text-zinc-400 leading-relaxed">{phase.summary}</p>
          )}
          {phase.sessionId && (
            <a
              href={`/sessions/${phase.sessionId}`}
              className="text-xs text-indigo-400 hover:text-indigo-300 mt-1 inline-block"
              data-testid={`phase-session-link-${phase.id}`}
            >
              View session &rarr;
            </a>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function PhaseProgress({
  phases,
  currentPhaseId,
  onPhaseClick,
  expandedPhaseIds,
}: PhaseProgressProps) {
  const [localExpanded, setLocalExpanded] = useState<Set<string>>(new Set());
  const expanded = expandedPhaseIds ?? localExpanded;

  function handleClick(phaseId: string) {
    if (onPhaseClick) {
      onPhaseClick(phaseId);
    } else {
      setLocalExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(phaseId)) {
          next.delete(phaseId);
        } else {
          next.add(phaseId);
        }
        return next;
      });
    }
  }

  if (phases.length === 0) {
    return (
      <div className="px-3 py-4 text-xs text-zinc-600 text-center">
        Phases will appear here once planning begins.
      </div>
    );
  }

  return (
    <div className="space-y-1" data-testid="phase-progress" role="list" aria-label="Phase progress">
      {phases.map((phase) => (
        <div key={phase.id} role="listitem">
          <PhaseItem
            phase={phase}
            isCurrent={phase.id === currentPhaseId}
            isExpanded={expanded.has(phase.id)}
            onClick={() => handleClick(phase.id)}
          />
        </div>
      ))}
    </div>
  );
}
