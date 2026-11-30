"use client";

import { useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { resetSegments } from "@/lib/sessions-shared";

// ─── Reset confirm modal ──────────────────────────────────────────────────────

interface ResetConfirmModalProps {
  onConfirm: () => void;
  onCancel: () => void;
  loading: boolean;
}

function ResetConfirmModal({ onConfirm, onCancel, loading }: ResetConfirmModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reset-title"
    >
      <div className="bg-zinc-900 border border-zinc-700 rounded-sm shadow-xl w-full max-w-sm mx-4 p-5 space-y-4">
        <div className="space-y-1">
          <h2 id="reset-title" className="text-sm font-semibold text-zinc-100">
            Reset manual edits
          </h2>
          <p className="text-xs text-zinc-400">
            Clear all manual edits and re-segment automatically? This is irreversible.
          </p>
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={onCancel}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={onConfirm}
            className="px-3 py-1.5 text-xs bg-rose-500/10 border border-rose-500/30 text-rose-400 hover:bg-rose-500/20 rounded-sm transition-colors"
          >
            {loading ? "Resetting…" : "Reset"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── ResetManualButton ────────────────────────────────────────────────────────

export interface ResetManualButtonProps {
  sessionId: string;
  hasManualOverrides: boolean;
  onSuccess?: () => void;
}

export function ResetManualButton({ sessionId, hasManualOverrides, onSuccess }: ResetManualButtonProps) {
  const [showConfirm, setShowConfirm] = useState(false);
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  const handleConfirm = useCallback(async () => {
    setLoading(true);
    try {
      await resetSegments(sessionId);
      setShowConfirm(false);
      onSuccess?.();
      router.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Reset failed: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [sessionId, router, onSuccess]);

  if (!hasManualOverrides) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setShowConfirm(true)}
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10 border border-zinc-700 hover:border-rose-500/30 rounded-sm transition-colors"
        data-testid="reset-manual-button"
        aria-label="Reset manual edits"
      >
        Reset manual edits
      </button>

      {showConfirm && (
        <ResetConfirmModal
          onConfirm={handleConfirm}
          onCancel={() => setShowConfirm(false)}
          loading={loading}
        />
      )}
    </>
  );
}
