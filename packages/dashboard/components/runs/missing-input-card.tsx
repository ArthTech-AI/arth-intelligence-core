/**
 * missing-input-card.tsx — EC-12 skipped-phase dependency card.
 *
 * Renders inline (NOT a modal — no role=dialog) when a running phase needs
 * output from a phase that was skipped upstream.
 *
 * DS-3:  listens for arth:run:blocking-event with detail.type==='missing_input'
 *        and scrollIntoView when triggered.
 *
 * Three actions:
 *  1. "Retry skipped phase" — POST /api/runs/:runId/phases/:phaseId/replan?from=:missingFromPhase
 *  2. "Provide manually"   — inline textarea; submits via inject endpoint with
 *                            text prefixed "[MANUAL OVERRIDE FOR {phase}]:"
 *  3. "Cancel run"         — two-step confirmation (matches redteam-gate pattern)
 *                            POST /api/runs/:runId/cancel
 */

"use client";

import { useEffect, useRef, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface MissingInputCardProps {
  runId: string;
  phaseId: string;
  /** Display name of the currently blocked phase */
  phaseName: string;
  /** The upstream skipped phase whose output is needed */
  missingFromPhase: string;
  /** Override URLs for tests */
  replanUrl?: (runId: string, phaseId: string, from: string) => string;
  injectUrl?: (runId: string) => string;
  cancelUrl?: (runId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultReplanUrl(runId: string, phaseId: string, from: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/phases/${encodeURIComponent(phaseId)}/replan?from=${encodeURIComponent(from)}`;
}

function defaultInjectUrl(runId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/inject`;
}

function defaultCancelUrl(runId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/cancel`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function MissingInputCard({
  runId,
  phaseId,
  phaseName,
  missingFromPhase,
  replanUrl,
  injectUrl,
  cancelUrl,
}: MissingInputCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);

  // DS-3: auto-scroll when a missing_input blocking event fires for this phase
  useEffect(() => {
    function handleBlocking(e: Event) {
      const ce = e as CustomEvent<{ type?: string; phaseId?: string }>;
      if (ce.detail?.type !== "missing_input") return;
      if (ce.detail?.phaseId && ce.detail.phaseId !== phaseId) return;
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    window.addEventListener("arth:run:blocking-event", handleBlocking);
    return () => window.removeEventListener("arth:run:blocking-event", handleBlocking);
  }, [phaseId]);

  // Mode: null = top-level action buttons; "manual" = inline textarea
  const [mode, setMode] = useState<null | "manual">(null);
  const [manualText, setManualText] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resolved, setResolved] = useState(false);
  const [resolvedAction, setResolvedAction] = useState<"retry" | "manual" | "cancel" | null>(null);

  // Two-step cancel confirmation (matches redteam-gate pattern)
  const [confirmCancel, setConfirmCancel] = useState(false);

  // ─── Action handlers ──────────────────────────────────────────────────────

  async function handleRetry() {
    setIsSubmitting(true);
    setError(null);
    try {
      const urlFn = replanUrl ?? defaultReplanUrl;
      const res = await fetch(urlFn(runId, phaseId, missingFromPhase), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        return;
      }
      setResolved(true);
      setResolvedAction("retry");
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleManualSubmit() {
    const trimmed = manualText.trim();
    if (!trimmed) {
      setError("Please provide the missing input.");
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      const urlFn = injectUrl ?? defaultInjectUrl;
      const instruction = `[MANUAL OVERRIDE FOR ${missingFromPhase}]: ${trimmed}`;
      const res = await fetch(urlFn(runId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        return;
      }
      setResolved(true);
      setResolvedAction("manual");
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleCancel() {
    setIsSubmitting(true);
    setError(null);
    try {
      const urlFn = cancelUrl ?? defaultCancelUrl;
      const res = await fetch(urlFn(runId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: `Missing input from skipped phase: ${missingFromPhase}` }),
      });
      if (res.status === 423) {
        setError("Cannot cancel: a git push is in progress. Wait for it to finish.");
        setConfirmCancel(false);
        return;
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        setConfirmCancel(false);
        return;
      }
      setResolved(true);
      setResolvedAction("cancel");
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
      setConfirmCancel(false);
    }
  }

  // ─── Resolved state ───────────────────────────────────────────────────────

  if (resolved) {
    const labels: Record<string, string> = {
      retry: `Retrying skipped phase "${missingFromPhase}"…`,
      manual: "Manual input submitted — continuing.",
      cancel: "Run cancelled.",
    };
    return (
      <div
        ref={cardRef}
        className="border border-zinc-700 bg-zinc-900 rounded-sm px-3 py-2 flex items-center gap-2"
        data-testid="missing-input-card-resolved"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-zinc-500 flex-shrink-0" aria-hidden="true" />
        <span className="text-sm text-zinc-400">{labels[resolvedAction ?? "cancel"] ?? "Resolved."}</span>
      </div>
    );
  }

  // ─── Main render ──────────────────────────────────────────────────────────

  return (
    <div
      ref={cardRef}
      className="border border-amber-700 bg-amber-950/20 rounded-sm overflow-hidden"
      data-testid="missing-input-card"
      // NO role=dialog — inline component per spec
      aria-labelledby="missing-input-heading"
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-amber-800">
        <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse flex-shrink-0" aria-hidden="true" />
        <span
          id="missing-input-heading"
          className="text-xs font-medium text-amber-300 uppercase tracking-wide"
        >
          Missing input
        </span>
      </div>

      {/* Description */}
      <div className="px-3 py-3">
        <p className="text-sm text-zinc-200 leading-relaxed">
          This phase needs output from{" "}
          <strong className="text-amber-300 font-medium">{missingFromPhase}</strong>, which was
          skipped.{" "}
          <span className="text-zinc-400">
            Choose how to proceed for <strong className="text-zinc-300">{phaseName}</strong>.
          </span>
        </p>
      </div>

      {error && (
        <div className="px-3 pb-2">
          <p className="text-xs text-red-400" role="alert">{error}</p>
        </div>
      )}

      {/* ─── Manual input inline textarea ─── */}
      {mode === "manual" && (
        <div className="px-3 pb-3 space-y-2 border-t border-amber-800/50 pt-3">
          <label
            htmlFor="missing-input-manual-text"
            className="block text-xs font-medium text-zinc-400"
          >
            Paste the missing output from <span className="text-amber-300">{missingFromPhase}</span>
          </label>
          <textarea
            id="missing-input-manual-text"
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            rows={4}
            placeholder={`Paste or type the missing output from ${missingFromPhase}…`}
            className="w-full resize-none bg-zinc-950 border border-zinc-700 rounded-sm px-2 py-1.5 text-sm text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-indigo-600 disabled:opacity-40"
            disabled={isSubmitting}
            data-testid="manual-input-textarea"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleManualSubmit()}
              disabled={isSubmitting || !manualText.trim()}
              className="px-3 py-1.5 text-xs font-medium rounded-sm bg-amber-700 hover:bg-amber-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              data-testid="btn-manual-submit"
              aria-label="Submit manual input"
            >
              {isSubmitting ? "Submitting…" : "Submit manual input"}
            </button>
            <button
              type="button"
              onClick={() => { setMode(null); setManualText(""); setError(null); }}
              disabled={isSubmitting}
              className="px-3 py-1.5 text-xs rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 disabled:opacity-40 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              data-testid="btn-manual-cancel"
              aria-label="Cancel manual input"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ─── Action buttons (shown when not in manual mode) ─── */}
      {mode !== "manual" && (
        <div className="px-3 pb-3 pt-2 border-t border-amber-800/50 space-y-2">
          {/* Two-step cancel confirmation */}
          {confirmCancel ? (
            <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Confirm cancel run">
              <span className="text-xs text-red-300">Cancel this run?</span>
              <button
                type="button"
                onClick={() => void handleCancel()}
                disabled={isSubmitting}
                className="px-2 py-1 text-xs font-medium rounded-sm bg-red-700 hover:bg-red-600 text-red-100 disabled:opacity-40 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label="Confirm cancel run"
                data-testid="btn-cancel-confirm"
              >
                {isSubmitting ? "Cancelling…" : "Yes, cancel run"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmCancel(false)}
                disabled={isSubmitting}
                className="px-2 py-1 text-xs rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 disabled:opacity-40 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label="Keep run — do not cancel"
                data-testid="btn-cancel-abort"
              >
                Keep run
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              {/* Retry skipped phase */}
              <button
                type="button"
                onClick={() => void handleRetry()}
                disabled={isSubmitting}
                className="px-3 py-1.5 text-xs font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label={`Retry skipped phase ${missingFromPhase}`}
                data-testid="btn-retry-skipped"
              >
                {isSubmitting ? "Starting…" : `Retry skipped phase`}
              </button>

              {/* Provide manually */}
              <button
                type="button"
                onClick={() => { setMode("manual"); setError(null); }}
                disabled={isSubmitting}
                className="px-3 py-1.5 text-xs font-medium rounded-sm bg-zinc-700 hover:bg-zinc-600 text-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label="Provide missing input manually"
                data-testid="btn-provide-manually"
              >
                Provide manually
              </button>

              {/* Cancel run — first step */}
              <button
                type="button"
                onClick={() => setConfirmCancel(true)}
                disabled={isSubmitting}
                className="px-3 py-1.5 text-xs rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-400 hover:text-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label="Cancel run"
                data-testid="btn-cancel-run"
              >
                Cancel run
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
