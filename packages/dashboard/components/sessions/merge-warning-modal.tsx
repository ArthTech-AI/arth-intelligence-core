"use client";

// ─── MergeWarningModal ────────────────────────────────────────────────────────

export interface MergeWarningModalProps {
  warning: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function MergeWarningModal({ warning, onConfirm, onCancel }: MergeWarningModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="merge-warning-title"
    >
      <div className="bg-zinc-900 border border-zinc-700 rounded-sm shadow-xl w-full max-w-sm mx-4 p-5 space-y-4">
        <div className="space-y-1">
          <h2
            id="merge-warning-title"
            className="text-sm font-semibold text-zinc-100"
          >
            Merge warning
          </h2>
          <p className="text-xs text-zinc-400">{warning}</p>
          <p className="text-xs text-zinc-500">
            The resulting segment's duration will include dead time. Confirm?
          </p>
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-3 py-1.5 text-xs bg-amber-500/10 border border-amber-500/30 text-amber-400 hover:bg-amber-500/20 rounded-sm transition-colors"
          >
            Merge anyway
          </button>
        </div>
      </div>
    </div>
  );
}
