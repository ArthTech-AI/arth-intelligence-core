/**
 * inject-input.tsx — Inline inject instruction UI.
 *
 * DS-6:  Two-step confirmation: user types, then clicks "Send to agent" which is
 *        distinct from typing. A one-line summary "This will be injected before
 *        the next agent turn." appears above the button.
 * API:   POST /api/runs/:runId/inject { instruction: string }
 *        Max 2000 chars; rate-limited 20/run.
 *        Returns 429 if rate-limited; 413 if over length.
 */

"use client";

import { useState } from "react";

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_CHARS = 2000;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface InjectInputProps {
  runId: string;
  /** Rate limit remaining injections (displayed as pill) */
  remainingInjections?: number;
  maxInjections?: number;
  onClose?: () => void;
  /** Override the inject URL for tests */
  injectUrl?: (runId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultInjectUrl(runId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/inject`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function InjectInput({
  runId,
  remainingInjections,
  maxInjections = 20,
  onClose,
  injectUrl,
}: InjectInputProps) {
  const [text, setText] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  // DS-6: two-step confirmation — first click → confirming state; second click → fires
  const [confirming, setConfirming] = useState(false);

  const charCount = text.length;
  const overLimit = charCount > MAX_CHARS;
  const isEmpty = text.trim().length === 0;
  const canSubmit = !isEmpty && !overLimit && !isSubmitting;

  async function handleSend() {
    if (!canSubmit) return;
    setIsSubmitting(true);
    setError(null);

    try {
      const urlFn = injectUrl ?? defaultInjectUrl;
      const url = urlFn(runId);
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: text.trim() }),
      });

      if (res.status === 429) {
        setError("Rate limit reached (20 injections per run). Try replanning instead.");
        return;
      }
      if (res.status === 413) {
        setError("Instruction too long (max 2000 characters).");
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        setError(body.message ?? `Error ${res.status}`);
        return;
      }

      setSent(true);
      setTimeout(() => {
        onClose?.();
      }, 1500);
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  if (sent) {
    return (
      <div className="border border-zinc-700 rounded-sm px-3 py-2 bg-zinc-900">
        <p className="text-xs text-emerald-400">Injection queued — will be applied before the next agent turn.</p>
      </div>
    );
  }

  return (
    <div
      className="border border-zinc-700 rounded-sm overflow-hidden bg-zinc-900"
      data-testid="inject-input"
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-800">
        <span className="text-xs font-medium text-zinc-300 uppercase tracking-wide">Inject instruction</span>
        <div className="flex items-center gap-2">
          {remainingInjections !== undefined && (
            <span
              className={`text-xs px-1.5 py-0.5 rounded-full font-mono ${
                remainingInjections <= 3
                  ? "bg-amber-950/50 text-amber-400 border border-amber-700"
                  : "bg-zinc-800 text-zinc-400"
              }`}
              aria-label={`${remainingInjections} of ${maxInjections} injections remaining`}
            >
              {remainingInjections}/{maxInjections}
            </span>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="text-xs text-zinc-500 hover:text-zinc-300"
              aria-label="Close inject input"
            >
              &#10005;
            </button>
          )}
        </div>
      </div>

      <div className="px-3 py-2 space-y-2">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Add an instruction for the agent (e.g. 'also add accessibility attributes')…"
          rows={3}
          className="w-full resize-none bg-zinc-950 border border-zinc-800 rounded-sm px-2 py-1.5 text-sm text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-indigo-600"
          disabled={isSubmitting}
          aria-label="Instruction to inject"
        />

        <div className="flex items-center justify-between">
          <span
            className={`text-xs font-mono ${overLimit ? "text-red-400" : "text-zinc-600"}`}
            aria-live="polite"
          >
            {charCount}/{MAX_CHARS}
          </span>
        </div>

        {/* DS-6: summary line above the button */}
        {!isEmpty && !overLimit && (
          <p className="text-xs text-zinc-500 italic">
            This will be injected before the next agent turn.
          </p>
        )}

        {error && (
          <p className="text-xs text-red-400" role="alert">{error}</p>
        )}

        {/* DS-6: two-step confirmation — first click shows "Confirm send?" prompt;
            second click actually fires the POST. This prevents accidental injection. */}
        <div className="flex justify-end gap-2">
          {confirming ? (
            <>
              <span className="text-xs text-zinc-400 self-center">Send to agent?</span>
              <button
                type="button"
                onClick={() => { setConfirming(false); void handleSend(); }}
                disabled={!canSubmit}
                className="px-3 py-1.5 text-xs font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label="Confirm: send instruction to agent"
                data-testid="inject-confirm-button"
              >
                {isSubmitting ? "Sending…" : "Confirm send"}
              </button>
              <button
                type="button"
                onClick={() => setConfirming(false)}
                className="px-3 py-1.5 text-xs rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label="Cancel send"
                data-testid="inject-cancel-button"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => { if (canSubmit) setConfirming(true); }}
              disabled={!canSubmit}
              className="px-3 py-1.5 text-xs font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              aria-label="Send instruction to agent"
              data-testid="inject-send-button"
            >
              {isSubmitting ? "Sending…" : "Send to agent"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
