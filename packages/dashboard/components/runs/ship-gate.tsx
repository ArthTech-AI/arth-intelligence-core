/**
 * ship-gate.tsx — Ship confirmation gate card.
 *
 * AD-7:  Always rendered for the /ship phase even with bypass_permissions=true.
 *        There is NO configuration flag that bypasses this gate silently (US-5).
 * EC-D:  Re-rendered after /ship failure (ship_gate_confirmed resets to false on failure).
 * EC-H:  Cancel button awareness — surfaced via 423 from cancel API; gate shows
 *        "Push in progress — cannot cancel" if shipGateLocked.
 * DS-7:  Confirm button label: "Confirm push to {targetRemote}/{branch}".
 *        Ship summary: branch, commitCount, targetRemote, prUrl?, action.
 * Inline: NOT a modal.
 * API:   POST /api/runs/:runId/phases/:phaseId/confirm-ship { confirmed, prTitle? }
 */

"use client";

import { useRef, useEffect, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ShipSummary {
  branch: string;
  commitCount: number;
  targetRemote: string;
  prUrl?: string | null;
  action: "push" | "merge" | "pr";
}

export interface ShipGateProps {
  runId: string;
  phaseId: string;
  shipSummary?: ShipSummary | null;
  /** AD-7: always rendered even when bypass_permissions=true */
  bypassPermissions?: boolean;
  /** EC-H: git push is locked — cannot cancel */
  shipGateLocked?: boolean;
  /** EC-D: flag — gate already confirmed (resets on failure) */
  alreadyConfirmed?: boolean;
  /** Failure message from a previous ship attempt */
  failureMessage?: string | null;
  /** EC-4: user elected "Continue past QA failure" — show amber warning badge */
  qaSkipped?: boolean;
  /** Override URL for tests */
  confirmUrl?: (runId: string, phaseId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultConfirmUrl(runId: string, phaseId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/phases/${encodeURIComponent(phaseId)}/confirm-ship`;
}

function actionLabel(summary: ShipSummary | null | undefined): string {
  if (!summary) return "Confirm Ship";
  const { targetRemote, branch } = summary;
  return `Confirm push to ${targetRemote}/${branch}`;
}

function actionDescription(summary: ShipSummary | null | undefined): string {
  if (!summary) return "Review the changes that will be shipped before confirming.";
  const parts = [`Branch: ${summary.branch}`, `${summary.commitCount} commit${summary.commitCount !== 1 ? "s" : ""}`];
  if (summary.prUrl) parts.push(`PR: ${summary.prUrl}`);
  return parts.join(" · ");
}

// ─── Component ────────────────────────────────────────────────────────────────

export function ShipGate({
  runId,
  phaseId,
  shipSummary,
  bypassPermissions = false,
  shipGateLocked = false,
  alreadyConfirmed = false,
  failureMessage,
  qaSkipped = false,
  confirmUrl,
}: ShipGateProps) {
  const cardRef = useRef<HTMLDivElement>(null);

  // DS-3: auto-scroll when a ship_confirmation blocking event fires
  useEffect(() => {
    function handleBlocking(e: Event) {
      const ce = e as CustomEvent<{ type?: string }>;
      if (ce.detail?.type !== "ship_confirmation") return;
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      // A11y: move focus to first interactive element in the card when it opens
      const first = cardRef.current?.querySelector<HTMLElement>("button, input, textarea, [tabindex]");
      first?.focus();
    }
    window.addEventListener("arth:run:blocking-event", handleBlocking);
    return () => window.removeEventListener("arth:run:blocking-event", handleBlocking);
  }, []);

  // EC-D: gate always re-renders if ship_gate_confirmed resets (parent passes alreadyConfirmed=false)
  const [confirmed, setConfirmed] = useState(false);
  const [aborted, setAborted] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(isConfirmed: boolean) {
    setIsSubmitting(true);
    setError(null);
    try {
      const urlFn = confirmUrl ?? defaultConfirmUrl;
      const url = urlFn(runId, phaseId);
      const body: Record<string, unknown> = { confirmed: isConfirmed };
      if (isConfirmed && prTitle.trim()) {
        body["prTitle"] = prTitle.trim();
      }
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        return;
      }
      if (isConfirmed) {
        setConfirmed(true);
      } else {
        setAborted(true);
      }
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  if (confirmed && !failureMessage) {
    return (
      <div
        ref={cardRef}
        className="border border-emerald-700 bg-emerald-950/20 rounded-sm px-3 py-2 flex items-center gap-2"
        data-testid="ship-gate-confirmed"
      >
        <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
        <span className="text-sm text-emerald-300">Ship confirmed — pushing.</span>
      </div>
    );
  }

  if (aborted) {
    return (
      <div
        ref={cardRef}
        className="border border-zinc-700 bg-zinc-900 rounded-sm px-3 py-2 flex items-center gap-2"
        data-testid="ship-gate-aborted"
      >
        <span className="text-sm text-zinc-400">Ship aborted. Run summary below.</span>
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      className="border border-amber-700 bg-amber-950/20 rounded-sm overflow-hidden"
      data-testid="ship-gate"
      // SC-4: NO role=dialog
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-amber-800">
        <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" aria-hidden="true" />
        <span className="text-xs font-medium text-amber-300 uppercase tracking-wide">
          Ship confirmation required
        </span>
        {/* EC-4: amber badge when user elected "Continue past QA failure" */}
        {qaSkipped && (
          <span
            className="ml-2 bg-amber-500/10 text-amber-300 border border-amber-500/30 px-2 py-0.5 rounded-sm text-xs font-mono"
            aria-label="QA was skipped — review carefully before shipping"
            data-testid="qa-skipped-badge"
          >
            ⚠ QA skipped — review carefully before shipping
          </span>
        )}
        {bypassPermissions && (
          <span className="ml-auto text-xs text-zinc-500">bypass_permissions=true (gate still required)</span>
        )}
      </div>

      {/* Failure message from EC-D */}
      {failureMessage && (
        <div className="px-3 py-2 border-b border-red-800 bg-red-950/20">
          <p className="text-xs text-red-300 font-medium mb-0.5">Previous ship attempt failed</p>
          <p className="text-xs text-red-400 font-mono">{failureMessage}</p>
          <p className="text-xs text-zinc-500 mt-1">Confirmation has been reset — please review and confirm again.</p>
        </div>
      )}

      {/* EC-H: git push locked warning */}
      {shipGateLocked && (
        <div className="px-3 py-2 border-b border-amber-800 bg-amber-950/30">
          <p className="text-xs text-amber-300">
            A git push is currently in progress. Wait for it to complete or fail before taking action.
          </p>
        </div>
      )}

      {/* Ship summary (DS-7) */}
      <div className="px-3 py-3">
        <p className="text-sm text-zinc-300 mb-1">{actionDescription(shipSummary)}</p>
        {shipSummary?.prUrl && (
          <a
            href={shipSummary.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-indigo-400 hover:text-indigo-300"
          >
            Open PR &rarr;
          </a>
        )}
      </div>

      {/* Optional PR title field */}
      {shipSummary?.action === "pr" && (
        <div className="px-3 pb-2">
          <input
            type="text"
            value={prTitle}
            onChange={(e) => setPrTitle(e.target.value)}
            placeholder="PR title (optional override)"
            className="w-full bg-zinc-900 border border-zinc-700 rounded-sm px-2 py-1.5 text-sm text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-indigo-600"
          />
        </div>
      )}

      {error && (
        <div className="px-3 pb-2">
          <p className="text-xs text-red-400" role="alert">{error}</p>
        </div>
      )}

      {/* Action buttons */}
      <div className="px-3 pb-3 flex items-center gap-2">
        <button
          type="button"
          onClick={() => void submit(true)}
          disabled={isSubmitting || shipGateLocked || alreadyConfirmed}
          className="px-3 py-1.5 text-xs font-medium rounded-sm bg-emerald-800 hover:bg-emerald-700 text-emerald-100 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
          aria-label={actionLabel(shipSummary)}
          data-testid="btn-confirm-ship"
        >
          {isSubmitting ? "Confirming…" : (alreadyConfirmed ? "Already confirmed" : actionLabel(shipSummary))}
        </button>
        <button
          type="button"
          onClick={() => void submit(false)}
          disabled={isSubmitting || shipGateLocked}
          className="px-3 py-1.5 text-xs font-medium rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
          aria-label="Abort ship"
          data-testid="btn-abort-ship"
        >
          Abort Ship
        </button>
      </div>
    </div>
  );
}
