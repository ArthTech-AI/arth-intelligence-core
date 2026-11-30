/**
 * amend-plan-editor.tsx — Markdown editor for plan amendments (DS-14).
 *
 * Opens as a side sheet/overlay (NOT a blocking modal — inline in the page).
 * Shows the current plan markdown and lets the user edit + save.
 * POST /api/runs/:id/amend-plan { markdown_diff }
 * Returns { scope_hash_before, scope_hash_after, affected_phases }
 * Options after save: Continue / Re-run affected phases / Discard
 */

"use client";

import { useEffect, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

interface AmendResult {
  scopeHashBefore: string;
  scopeHashAfter: string;
  affectedPhases: string[];
}

export interface AmendPlanEditorProps {
  runId: string;
  /** Current plan markdown content (pre-filled in editor) */
  currentPlan?: string | null;
  /** Whether the editor is open */
  open: boolean;
  onClose: () => void;
  /** Called after amendment is saved, with the result */
  onSaved?: (result: AmendResult) => void;
  /** Override URL for tests */
  amendUrl?: (runId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultAmendUrl(runId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/amend-plan`;
}

/** Compute a naive line-level diff for display */
function computeDiff(original: string, edited: string): string {
  if (original === edited) return "No changes.";
  const origLines = original.split("\n");
  const editLines = edited.split("\n");
  const lines: string[] = [];
  const maxLen = Math.max(origLines.length, editLines.length);
  for (let i = 0; i < maxLen; i++) {
    const o = origLines[i] ?? "";
    const e = editLines[i] ?? "";
    if (o !== e) {
      if (o) lines.push(`- ${o}`);
      if (e) lines.push(`+ ${e}`);
    }
  }
  if (lines.length === 0) return "No text-level changes detected.";
  return lines.slice(0, 50).join("\n") + (lines.length > 50 ? "\n…" : "");
}

// ─── Component ────────────────────────────────────────────────────────────────

export function AmendPlanEditor({
  runId,
  currentPlan,
  open,
  onClose,
  onSaved,
  amendUrl,
}: AmendPlanEditorProps) {
  const [editedPlan, setEditedPlan] = useState(currentPlan ?? "");
  const [showDiff, setShowDiff] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<AmendResult | null>(null);
  const [postAction, setPostAction] = useState<"continue" | "rerun" | "discard" | null>(null);

  // Reset when opened with new content
  useEffect(() => {
    if (open) {
      setEditedPlan(currentPlan ?? "");
      setSaved(null);
      setError(null);
      setShowDiff(false);
      setPostAction(null);
    }
  }, [open, currentPlan]);

  if (!open) return null;

  const diff = computeDiff(currentPlan ?? "", editedPlan);
  const hasChanges = (currentPlan ?? "") !== editedPlan;

  async function handleSave() {
    if (!hasChanges) {
      onClose();
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      const urlFn = amendUrl ?? defaultAmendUrl;
      const res = await fetch(urlFn(runId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown_diff: diff }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        return;
      }
      const data = (await res.json()) as {
        scope_hash_before: string;
        scope_hash_after: string;
        affected_phases: string[];
      };
      const result: AmendResult = {
        scopeHashBefore: data.scope_hash_before,
        scopeHashAfter: data.scope_hash_after,
        affectedPhases: data.affected_phases,
      };
      setSaved(result);
      onSaved?.(result);
    } catch {
      setError("Network error.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex"
      role="complementary"
      aria-label="Plan amendment editor"
    >
      {/* Backdrop */}
      <button
        type="button"
        className="absolute inset-0 bg-black/60"
        onClick={onClose}
        aria-label="Close plan editor"
        tabIndex={-1}
      />

      {/* Side sheet */}
      <div className="relative ml-auto w-full max-w-2xl h-full flex flex-col bg-zinc-950 border-l border-zinc-800 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800 flex-shrink-0">
          <div>
            <h2 className="text-sm font-medium text-zinc-200">Amend Plan</h2>
            <p className="text-xs text-zinc-500">Edit the plan markdown. Changes take effect on save.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-300 text-lg focus-visible:outline focus-visible:outline-indigo-500"
            aria-label="Close plan editor"
          >
            &#10005;
          </button>
        </div>

        {saved ? (
          /* Post-save options */
          <div className="flex-1 flex flex-col items-center justify-center px-6 space-y-4">
            <div className="text-center space-y-2">
              <p className="text-sm text-zinc-200 font-medium">Plan amended.</p>
              <p className="text-xs text-zinc-500">
                Scope hash: {saved.scopeHashBefore.slice(0, 8)} &rarr; {saved.scopeHashAfter.slice(0, 8)}
              </p>
              {saved.affectedPhases.length > 0 && (
                <p className="text-xs text-amber-400">
                  Affected phases: {saved.affectedPhases.join(", ")}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => { setPostAction("continue"); onClose(); }}
                className="px-3 py-1.5 text-xs font-medium rounded-sm bg-emerald-800 hover:bg-emerald-700 text-emerald-100 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              >
                Continue
              </button>
              {saved.affectedPhases.length > 0 && (
                <button
                  type="button"
                  onClick={() => { setPostAction("rerun"); onClose(); }}
                  className="px-3 py-1.5 text-xs font-medium rounded-sm bg-amber-800 hover:bg-amber-700 text-amber-100 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                >
                  Re-run affected phases
                </button>
              )}
              <button
                type="button"
                onClick={() => { setPostAction("discard"); setEditedPlan(currentPlan ?? ""); setSaved(null); }}
                className="px-3 py-1.5 text-xs font-medium rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              >
                Discard
              </button>
            </div>
            {postAction && <p className="text-xs text-zinc-600">Action: {postAction}</p>}
          </div>
        ) : (
          <>
            {/* Editor */}
            <div className="flex-1 min-h-0 px-4 py-3 flex flex-col gap-3">
              <textarea
                value={editedPlan}
                onChange={(e) => setEditedPlan(e.target.value)}
                className="flex-1 min-h-0 resize-none bg-zinc-900 border border-zinc-700 rounded-sm px-3 py-2 text-sm text-zinc-200 placeholder-zinc-600 font-mono focus:outline-none focus:border-indigo-600"
                placeholder="Plan markdown content…"
                aria-label="Plan content editor"
              />

              {/* Diff view */}
              {hasChanges && (
                <div>
                  <button
                    type="button"
                    className="text-xs text-zinc-500 hover:text-zinc-300 underline mb-2"
                    onClick={() => setShowDiff((v) => !v)}
                  >
                    {showDiff ? "Hide diff" : "Show diff"}
                  </button>
                  {showDiff && (
                    <pre className="text-xs font-mono bg-zinc-950 border border-zinc-800 rounded-sm p-2 overflow-x-auto max-h-40 whitespace-pre-wrap text-zinc-400">
                      {diff}
                    </pre>
                  )}
                </div>
              )}

              {error && <p className="text-xs text-red-400" role="alert">{error}</p>}
            </div>

            {/* Footer */}
            <div className="flex-shrink-0 border-t border-zinc-800 px-4 py-3 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={isSubmitting}
                className="px-3 py-1.5 text-xs font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
                aria-label="Save plan amendment"
              >
                {isSubmitting ? "Saving…" : hasChanges ? "Save amendment" : "No changes"}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-3 py-1.5 text-xs font-medium rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              >
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
