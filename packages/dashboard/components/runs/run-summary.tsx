/**
 * run-summary.tsx — Terminal-state summary card (DS-8).
 *
 * Rendered by run-detail when runs.status ∈ {completed, failed, cancelled}.
 * Shows: phases completed, wall-clock, total cost, artifact list, session deep-links.
 */

"use client";

import Link from "next/link";
import { PHASE_DISPLAY_LABEL, RUN_STATUS_COLOR, type RunStatus, type DbPhase } from "./run-tokens";
import { formatCost } from "@/lib/format-currency";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PhaseArtifact {
  phaseId: string;
  phase: string;
  sessionId?: string | null;
  costUsd: number | null;
  startedAt?: string | null;
  endedAt?: string | null;
  status: string;
}

export interface RunSummaryProps {
  runId: string;
  goal: string;
  status: RunStatus;
  startedAt?: string | null;
  endedAt?: string | null;
  costUsd: number | null;
  phases: PhaseArtifact[];
  projectId?: string | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isDbPhase(s: string): s is DbPhase {
  return ["planning", "implement", "qa", "review_pr", "ship"].includes(s);
}

function phaseLabel(phase: string): string {
  if (isDbPhase(phase)) return PHASE_DISPLAY_LABEL[phase];
  return phase;
}

function formatWallClock(startedAt: string | null | undefined, endedAt: string | null | undefined): string {
  if (!startedAt) return "–";
  const start = new Date(startedAt).getTime();
  const end = endedAt ? new Date(endedAt).getTime() : Date.now();
  const ms = end - start;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return iso;
  }
}

// ─── Phase summary row ────────────────────────────────────────────────────────

function PhaseSummaryRow({ phase, projectId }: { phase: PhaseArtifact; projectId?: string | null }) {
  const label = phaseLabel(phase.phase);
  const duration = formatWallClock(phase.startedAt, phase.endedAt);

  const statusColor =
    phase.status === "completed" ? "text-emerald-400" :
    phase.status === "failed" ? "text-red-400" :
    phase.status === "skipped" ? "text-zinc-500" : "text-zinc-400";

  return (
    <div className="flex items-center gap-3 py-1.5 border-b border-zinc-800 last:border-0">
      <span className="text-xs font-medium text-zinc-300 w-16 flex-shrink-0">{label}</span>
      <span className={`text-xs font-mono ${statusColor}`}>{phase.status}</span>
      <span className="text-xs text-zinc-500 font-mono ml-auto">{duration}</span>
      <span className="text-xs text-zinc-600 font-mono">{phase.costUsd == null ? "Unknown" : formatCost(phase.costUsd)}</span>
      {phase.sessionId ? (
        <Link
          href={`/projects/${projectId ?? ""}/sessions?session=${encodeURIComponent(phase.sessionId)}`}
          className="text-xs text-indigo-400 hover:text-indigo-300 flex-shrink-0"
          aria-label={`View session for ${label} phase`}
        >
          Session &rarr;
        </Link>
      ) : (
        <span className="text-xs text-zinc-700 flex-shrink-0">No session</span>
      )}
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function RunSummary({ runId, goal, status, startedAt, endedAt, costUsd, phases, projectId }: RunSummaryProps) {
  const token = RUN_STATUS_COLOR[status];
  const completedPhases = phases.filter((p) => p.status === "completed").length;
  const wallClock = formatWallClock(startedAt, endedAt);
  const endDate = formatDate(endedAt);

  return (
    <div
      className={`border ${token.border} ${token.bg} rounded-sm overflow-hidden`}
      data-testid="run-summary"
    >
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-zinc-800">
        <div className={`h-2.5 w-2.5 rounded-full flex-shrink-0 ${token.dot}`} aria-hidden="true" />
        <div className="flex-1 min-w-0">
          <p className={`text-sm font-medium ${token.fg}`}>{status.charAt(0).toUpperCase() + status.slice(1)}</p>
          <p className="text-xs text-zinc-500 truncate">{goal}</p>
        </div>
        {endDate && (
          <span className="text-xs text-zinc-600 flex-shrink-0">{endDate}</span>
        )}
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 divide-x divide-zinc-800 border-b border-zinc-800">
        <div className="px-4 py-3">
          <p className="text-xs text-zinc-500 mb-0.5">Phases</p>
          <p className="text-sm font-medium text-zinc-200">{completedPhases}/{phases.length}</p>
        </div>
        <div className="px-4 py-3">
          <p className="text-xs text-zinc-500 mb-0.5">Wall clock</p>
          <p className="text-sm font-medium text-zinc-200">{wallClock}</p>
        </div>
        <div className="px-4 py-3">
          <p className="text-xs text-zinc-500 mb-0.5">Total cost</p>
          <p className="text-sm font-medium text-zinc-200">{costUsd == null ? "Unknown" : formatCost(costUsd)}</p>
        </div>
      </div>

      {/* Phase breakdown */}
      {phases.length > 0 && (
        <div className="px-4 py-3">
          <p className="text-xs font-medium text-zinc-500 uppercase tracking-wide mb-2">Phases</p>
          <div className="space-y-0">
            {phases.map((p) => (
              <PhaseSummaryRow key={p.phaseId} phase={p} projectId={projectId} />
            ))}
          </div>
        </div>
      )}

      {/* Run ID for reference */}
      <div className="px-4 pb-3">
        <p className="text-xs text-zinc-700 font-mono">Mission {runId.slice(0, 16)}&hellip;</p>
      </div>
    </div>
  );
}
