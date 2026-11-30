/**
 * run-composer.tsx — Feature brief input + Start Planning + concurrent-run banner.
 *
 * US-1:  Single multi-line text field + "Start Planning" button.
 * EC-7:  Concurrent-run blocking banner ("A run is already active for this project").
 * EC-I:  Trim + non-empty validation — button disabled until ≥1 non-whitespace char.
 * DS-12: Empty-state copy describing what Arth does.
 * API:   POST /api/projects/:projectId/runs { goal, options }
 *        Header: Idempotency-Key (generated from submission timestamp)
 *
 * Add 1: Calibrate button navigates to /project/[id]/calibrate (read-only preview).
 * Add 2: Onboard-style status banner (project | branch | uncommitted | stash | session).
 */

"use client";

import { useState } from "react";
import Link from "next/link";
import type { GitState } from "@arth/engine";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ComposerOptions {
  skipQa?: boolean;
  autoApprovePlan?: boolean;
  harness?: "claude-code";
}

export interface ActiveRunInfo {
  runId: string;
  goal: string;
  status: string;
}

/** Lightweight session ref for status banner. */
export interface ComposerLatestSession {
  sessionId: string;
  startedAt: string;
}

export interface RunComposerProps {
  projectId: string;
  projectName?: string;
  /** EC-7: set if an active run exists for this project */
  activeRun?: ActiveRunInfo | null;
  /** Add 2: git state for status banner (optional — gracefully hidden if absent) */
  gitState?: GitState | null;
  /** Add 2: latest session for status banner (optional) */
  latestSession?: ComposerLatestSession | null;
  /** Called after run is created (with new runId) */
  onRunCreated?: (runId: string) => void;
  /** Override the create URL for tests */
  createUrl?: (projectId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultCreateUrl(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/runs`;
}

function generateIdempotencyKey(): string {
  return `compose-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Format "Xm ago" / "Xh ago" / "Xd ago" relative time string. */
function relativeTime(isoStr: string): string {
  try {
    const diffMs = Date.now() - new Date(isoStr).getTime();
    const secs = Math.floor(diffMs / 1000);
    if (secs < 60) return `${secs}s ago`;
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  } catch {
    return "";
  }
}

// ─── Add 2: Onboard-style status banner ──────────────────────────────────────

interface StatusBannerProps {
  projectName: string;
  gitState?: GitState | null;
  latestSession?: ComposerLatestSession | null;
}

function StatusBanner({ projectName, gitState, latestSession }: StatusBannerProps) {
  const parts: string[] = [];

  // project name
  parts.push(projectName);

  // branch
  if (gitState?.branch) {
    parts.push(gitState.branch);
  }

  // uncommitted count
  if (gitState && typeof gitState.uncommitted === "number" && gitState.uncommitted > 0) {
    parts.push(`${gitState.uncommitted} uncommitted`);
  }

  // recent session
  if (latestSession?.startedAt) {
    const rel = relativeTime(latestSession.startedAt);
    if (rel) parts.push(`Recent session ${rel}`);
  }

  if (parts.length === 0) return null;

  return (
    <p
      className="text-xs font-mono text-zinc-500 px-4 pt-3 pb-0 leading-none"
      data-testid="composer-status-banner"
      aria-label="Project status"
    >
      {parts.join(" | ")}
    </p>
  );
}

// ─── EC-7 concurrent-run banner ───────────────────────────────────────────────

function ActiveRunBanner({ activeRun }: { activeRun: ActiveRunInfo }) {
  return (
    <div
      className="flex items-start gap-3 px-4 py-3 bg-amber-950/30 border border-amber-700 rounded-sm"
      role="alert"
      data-testid="active-run-banner"
    >
      <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse flex-shrink-0 mt-1" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-amber-300">A mission is already active for this project.</p>
        <p className="text-xs text-zinc-400 mt-0.5 truncate">
          Goal: {activeRun.goal} &nbsp;&middot;&nbsp;
          <a
            href={`/runs/${encodeURIComponent(activeRun.runId)}`}
            className="text-indigo-400 hover:text-indigo-300"
          >
            View mission &rarr;
          </a>
        </p>
        <p className="text-xs text-zinc-500 mt-1">Pause it or wait for it to complete before starting a new mission.</p>
      </div>
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function RunComposer({
  projectId,
  projectName,
  activeRun,
  gitState,
  latestSession,
  onRunCreated,
  createUrl,
}: RunComposerProps) {
  const [goal, setGoal] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idempotencyKey] = useState(generateIdempotencyKey);

  const isBlocked = Boolean(activeRun);
  const trimmed = goal.trim();
  const canSubmit = !isBlocked && !isSubmitting && trimmed.length > 0;

  async function handleSubmit() {
    if (!canSubmit) return;
    setIsSubmitting(true);
    setError(null);

    try {
      const urlFn = createUrl ?? defaultCreateUrl;
      const res = await fetch(urlFn(projectId), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          goal: trimmed,
          options: { harness: "claude-code" },
        }),
      });

      if (res.status === 409) {
        setError("Another mission is already active for this project. Refresh the page to see its status.");
        return;
      }
      if (res.status === 400) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? "Invalid request.");
        return;
      }
      if (res.status === 422) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? "Invalid flags in request.");
        return;
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        return;
      }

      const data = (await res.json()) as { runId: string };
      onRunCreated?.(data.runId);
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden" data-testid="run-composer">
      {/* Add 2: Onboard-style status banner */}
      {projectName && (
        <StatusBanner
          projectName={projectName}
          gitState={gitState}
          latestSession={latestSession}
        />
      )}

      {/* EC-7 banner */}
      {isBlocked && activeRun && (
        <div className="p-4 border-b border-zinc-800">
          <ActiveRunBanner activeRun={activeRun} />
        </div>
      )}

      <div className="p-4 space-y-4">
        {/* DS-12: empty-state orientation copy */}
        {!isBlocked && goal.trim().length === 0 && (
          <p className="text-xs text-zinc-500 leading-relaxed">
            Arth runs /planning &rarr; /implement &rarr; /qa &rarr; /review-pr &rarr; /ship via Claude Code.
            Typically 15&ndash;45 minutes and $0.50&ndash;$2.00 per run.
          </p>
        )}

        {/* Goal input */}
        <div className="space-y-1.5">
          <label
            htmlFor="run-goal"
            className="block text-xs font-medium text-zinc-400"
          >
            Describe the feature you want to build
          </label>
          <textarea
            id="run-goal"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="e.g. Add a per-project Orchestrate tab that launches the skill chain end-to-end with live narration…"
            rows={4}
            className="w-full resize-none bg-zinc-950 border border-zinc-700 rounded-sm px-3 py-2 text-sm text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-indigo-600 disabled:opacity-40"
            disabled={isBlocked || isSubmitting}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.metaKey) {
                void handleSubmit();
              }
            }}
            aria-label="Feature description"
            aria-describedby={error ? "composer-error" : undefined}
          />
        </div>

        {error && (
          <p id="composer-error" className="text-xs text-red-400" role="alert">{error}</p>
        )}

        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-zinc-600">
            {trimmed.length > 0 && !isBlocked
              ? `${trimmed.length} characters`
              : isBlocked ? "Disabled while a mission is active" : ""}
          </p>

          <div className="flex items-center gap-2">
            {/* Add 1: Calibrate button */}
            <Link
              href={`/project/${encodeURIComponent(projectId)}/calibrate`}
              className="px-3 py-2 text-xs font-medium rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 hover:border-zinc-600 focus-visible:outline focus-visible:outline-indigo-500 transition-colors whitespace-nowrap"
              aria-label="View calibration state for this project"
              data-testid="btn-calibrate"
            >
              Calibrate
            </Link>

            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
              className="px-4 py-2 text-sm font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              aria-label="Start planning this feature"
              data-testid="btn-start-planning"
            >
              {isSubmitting ? "Starting…" : "Start Planning"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
