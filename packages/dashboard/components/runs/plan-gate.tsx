/**
 * plan-gate.tsx — Plan approval gate card.
 *
 * US-1:  No phase begins until "Approve Plan" is clicked.
 * SC-2:  Zero runs begin phase execution before Approve click.
 * Inline: NOT a modal (role=dialog is prohibited per plan spec).
 * API:   POST /api/runs/:runId/phases/:phaseId/approve-plan { approved, edits? }
 */

"use client";

import { useRef, useEffect, useState } from "react";
import { FlagPicker } from "./flag-picker";
import type { PhaseFlagRegistry } from "./flag-picker";
import type { DbPhase } from "./run-tokens";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PlanGateProps {
  runId: string;
  phaseId: string;
  /** Plan summary text from the planning phase */
  planSummary?: string | null;
  /** Phase list from the plan (for flag picker — EC-J) */
  presentPhases?: DbPhase[];
  /** Flag registry for the plan phases */
  flagRegistry?: PhaseFlagRegistry[];
  /** Pre-selected flags from run options */
  initialFlagSelections?: Record<string, string[]>;
  /** Approval status — if already approved, shows approved state */
  approved?: boolean;
  /** Rejected state */
  rejected?: boolean;
  /** Override the URL for tests */
  approveUrl?: (runId: string, phaseId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultApproveUrl(runId: string, phaseId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/phases/${encodeURIComponent(phaseId)}/approve-plan`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function PlanGate({
  runId,
  phaseId,
  planSummary,
  presentPhases = [],
  flagRegistry = [],
  initialFlagSelections = {},
  approved: initialApproved = false,
  rejected: initialRejected = false,
  approveUrl,
}: PlanGateProps) {
  const cardRef = useRef<HTMLDivElement>(null);

  // DS-3: auto-scroll when a plan_approval blocking event fires
  useEffect(() => {
    function handleBlocking(e: Event) {
      const ce = e as CustomEvent<{ type?: string }>;
      if (ce.detail?.type !== "plan_approval") return;
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      // A11y: move focus to first interactive element in the card when it opens
      const first = cardRef.current?.querySelector<HTMLElement>("button, input, textarea, [tabindex]");
      first?.focus();
    }
    window.addEventListener("arth:run:blocking-event", handleBlocking);
    return () => window.removeEventListener("arth:run:blocking-event", handleBlocking);
  }, []);

  const [approved, setApproved] = useState(initialApproved);
  const [rejected, setRejected] = useState(initialRejected);
  const [edits, setEdits] = useState("");
  const [showEdits, setShowEdits] = useState(false);
  const [flagSelections, setFlagSelections] = useState<Record<string, string[]>>(initialFlagSelections);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(isApproved: boolean) {
    setIsSubmitting(true);
    setError(null);
    try {
      const urlFn = approveUrl ?? defaultApproveUrl;
      const url = urlFn(runId, phaseId);
      const body: Record<string, unknown> = {
        approved: isApproved,
        flagSelections,
      };
      if (showEdits && edits.trim()) {
        body["edits"] = edits.trim();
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
      if (isApproved) {
        setApproved(true);
      } else {
        setRejected(true);
      }
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  function handleFlagChange(phase: DbPhase, flags: string[]) {
    setFlagSelections((prev) => ({ ...prev, [phase]: flags }));
  }

  if (approved) {
    return (
      <div
        ref={cardRef}
        className="border border-emerald-700 bg-emerald-950/20 rounded-sm px-3 py-2 flex items-center gap-2"
        data-testid="plan-gate-approved"
      >
        <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
        <span className="text-sm text-emerald-300">Plan approved — phases running.</span>
      </div>
    );
  }

  if (rejected) {
    return (
      <div
        ref={cardRef}
        className="border border-amber-700 bg-amber-950/20 rounded-sm px-3 py-2 flex items-center gap-2"
        data-testid="plan-gate-rejected"
      >
        <span className="h-2 w-2 rounded-full bg-amber-400" aria-hidden="true" />
        <span className="text-sm text-amber-300">Plan rejected — replanning.</span>
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      className="border border-amber-700 bg-amber-950/20 rounded-sm overflow-hidden"
      data-testid="plan-gate"
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-amber-800">
        <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" aria-hidden="true" />
        <span className="text-xs font-medium text-amber-300 uppercase tracking-wide">Plan review</span>
      </div>

      {/* Plan summary */}
      {planSummary && (
        <div className="px-3 py-3">
          <p className="text-sm text-zinc-300 leading-relaxed whitespace-pre-wrap">{planSummary}</p>
        </div>
      )}

      {/* Flag picker (US-7) */}
      {flagRegistry.length > 0 && presentPhases.length > 0 && (
        <div className="px-3 pb-3 border-t border-amber-900/50">
          <p className="text-xs text-zinc-500 mt-3 mb-2">Phase flags (optional):</p>
          <FlagPicker
            presentPhases={presentPhases}
            registry={flagRegistry}
            selections={flagSelections}
            onChange={handleFlagChange}
          />
        </div>
      )}

      {/* Edit instructions */}
      <div className="px-3 pb-3 space-y-2">
        <button
          type="button"
          className="text-xs text-zinc-500 hover:text-zinc-300 underline"
          onClick={() => setShowEdits((v) => !v)}
        >
          {showEdits ? "Hide edit instructions" : "Add edit instructions (optional)"}
        </button>

        {showEdits && (
          <textarea
            value={edits}
            onChange={(e) => setEdits(e.target.value)}
            placeholder="Describe any changes to the plan before approving…"
            rows={3}
            className="w-full resize-none bg-zinc-900 border border-zinc-700 rounded-sm px-2 py-1.5 text-sm text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-indigo-600"
          />
        )}

        {error && <p className="text-xs text-red-400" role="alert">{error}</p>}

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void submit(true)}
            disabled={isSubmitting}
            className="px-3 py-1.5 text-xs font-medium rounded-sm bg-emerald-800 hover:bg-emerald-700 text-emerald-100 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
            aria-label="Approve plan and begin running phases"
            data-testid="btn-approve-plan"
          >
            {isSubmitting ? "Approving…" : "Approve Plan & Run"}
          </button>
          <button
            type="button"
            onClick={() => void submit(false)}
            disabled={isSubmitting}
            className="px-3 py-1.5 text-xs font-medium rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
            aria-label="Reject plan and trigger replan"
            data-testid="btn-replan-from-gate"
          >
            Replan
          </button>
        </div>
      </div>
    </div>
  );
}
