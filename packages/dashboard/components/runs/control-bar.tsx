/**
 * control-bar.tsx — Pause / Inject / Replan / Skip / Cancel controls.
 *
 * US-4:  Always visible during active run. Greyed appropriately by state.
 * EC-H:  Cancel button greyed with tooltip when ship_gate_locked_at is set (423).
 * API:   POST /api/runs/:id/{pause,resume,inject,replan,cancel}
 */

"use client";

import { useState } from "react";
import { InjectInput } from "./inject-input";
import type { RunStatus } from "./run-tokens";

// ─── Types ────────────────────────────────────────────────────────────────────

interface ControlBarProps {
  runId: string;
  runStatus: RunStatus;
  /** Set when ship_gate_locked_at is set — Cancel returns 423 (EC-H) */
  shipGateLocked?: boolean;
  /** Remaining injections for the rate-limit pill */
  remainingInjections?: number;
  /** Callbacks for pre-flight confirmation (replan / skip) */
  onReplan?: () => void;
  onSkip?: () => void;
  /** Control URL overrides for tests */
  pauseUrl?: (id: string) => string;
  resumeUrl?: (id: string) => string;
  cancelUrl?: (id: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const ACTIVE_STATUSES = new Set<RunStatus>([
  "running",
  "awaiting_user",
  "awaiting_gate",
]);
const PAUSABLE_STATUSES = new Set<RunStatus>(["running"]);
const RESUMABLE_STATUSES = new Set<RunStatus>(["paused"]);
const CANCELLABLE_STATUSES = new Set<RunStatus>([
  "queued",
  "planning",
  "running",
  "paused",
  "awaiting_user",
  "awaiting_gate",
]);

// ─── Button ───────────────────────────────────────────────────────────────────

interface CtrlBtnProps {
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  children: React.ReactNode;
  variant?: "default" | "danger" | "warn";
  testId?: string;
}

function CtrlBtn({ onClick, disabled = false, title, children, variant = "default", testId }: CtrlBtnProps) {
  const variantCls = {
    default: "bg-zinc-800 hover:bg-zinc-700 text-zinc-300",
    warn: "bg-amber-900/50 hover:bg-amber-800/50 text-amber-300 border border-amber-700",
    danger: "bg-red-900/50 hover:bg-red-800/50 text-red-300 border border-red-700",
  }[variant];

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={typeof children === "string" ? children : title}
      data-testid={testId}
      className={`px-2.5 py-1.5 text-xs rounded-sm font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 ${variantCls}`}
    >
      {children}
    </button>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function ControlBar({
  runId,
  runStatus,
  shipGateLocked = false,
  remainingInjections,
  onReplan,
  onSkip,
  pauseUrl,
  resumeUrl,
  cancelUrl,
}: ControlBarProps) {
  const [showInject, setShowInject] = useState(false);
  const [opError, setOpError] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);

  const isPaused = runStatus === "paused";
  const canPause = PAUSABLE_STATUSES.has(runStatus);
  const canResume = RESUMABLE_STATUSES.has(runStatus);
  const canCancel = CANCELLABLE_STATUSES.has(runStatus);
  const canInject = ACTIVE_STATUSES.has(runStatus) || isPaused;
  const isActive = canPause || canResume || canInject;

  async function postControl(path: string, urlOverride?: (id: string) => string) {
    setIsPending(true);
    setOpError(null);
    try {
      const urlFn = urlOverride ?? ((id: string) => `/api/runs/${encodeURIComponent(id)}/${path}`);
      const res = await fetch(urlFn(runId), { method: "POST" });
      if (res.status === 423) {
        setOpError("A git push is in progress. Wait for it to complete before cancelling.");
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        setOpError(body.message ?? `Error ${res.status}`);
      }
    } catch {
      setOpError("Network error.");
    } finally {
      setIsPending(false);
    }
  }

  if (!isActive && !canCancel) {
    return null;
  }

  return (
    <div className="space-y-2" data-testid="control-bar">
      <div className="flex items-center gap-2 flex-wrap">
        {/* Pause / Resume */}
        {canPause && (
          <CtrlBtn
            onClick={() => void postControl("pause", pauseUrl ? pauseUrl : undefined)}
            disabled={isPending}
            testId="btn-pause"
          >
            Pause
          </CtrlBtn>
        )}
        {canResume && (
          <CtrlBtn
            onClick={() => void postControl("resume", resumeUrl ? resumeUrl : undefined)}
            disabled={isPending}
            testId="btn-resume"
          >
            Resume
          </CtrlBtn>
        )}

        {/* Inject */}
        {canInject && (
          <CtrlBtn
            onClick={() => setShowInject((v) => !v)}
            testId="btn-inject"
          >
            {showInject ? "Close inject" : "Inject"}
          </CtrlBtn>
        )}

        {/* Replan */}
        {isActive && (
          <CtrlBtn
            onClick={() => onReplan?.()}
            disabled={isPending}
            variant="warn"
            testId="btn-replan"
          >
            Replan
          </CtrlBtn>
        )}

        {/* Skip */}
        {isActive && (
          <CtrlBtn
            onClick={() => onSkip?.()}
            disabled={isPending}
            testId="btn-skip"
          >
            Skip phase
          </CtrlBtn>
        )}

        {/* Cancel */}
        {canCancel && (
          <CtrlBtn
            onClick={() => void postControl("cancel", cancelUrl ? cancelUrl : undefined)}
            disabled={isPending || shipGateLocked}
            variant="danger"
            title={shipGateLocked ? "A git push is in progress — wait for it to complete before cancelling." : undefined}
            testId="btn-cancel"
          >
            Cancel run
          </CtrlBtn>
        )}
      </div>

      {opError && (
        <p className="text-xs text-red-400" role="alert">{opError}</p>
      )}

      {showInject && (
        <InjectInput
          runId={runId}
          remainingInjections={remainingInjections}
          onClose={() => setShowInject(false)}
        />
      )}
    </div>
  );
}
