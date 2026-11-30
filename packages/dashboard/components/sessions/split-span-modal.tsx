"use client";

import type { SpanRow } from "@/lib/sessions-shared";

// ─── SplitSpanModal ───────────────────────────────────────────────────────────

export interface SplitSpanModalProps {
  spans: SpanRow[];
  onConfirm: (spanId: string) => void;
  onCancel: () => void;
  loading?: boolean;
}

export function SplitSpanModal({ spans, onConfirm, onCancel, loading }: SplitSpanModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="split-title"
    >
      <div className="bg-zinc-900 border border-zinc-700 rounded-sm shadow-xl w-full max-w-md mx-4 p-5 space-y-4">
        <div className="space-y-1">
          <h2 id="split-title" className="text-sm font-semibold text-zinc-100">
            Split at span
          </h2>
          <p className="text-xs text-zinc-400">
            Select the span where the split should begin. All spans from this span onward move to a new segment.
          </p>
        </div>

        <div className="max-h-64 overflow-y-auto space-y-0 border border-zinc-800 rounded-sm">
          {spans.length === 0 ? (
            <p className="px-3 py-4 text-xs text-zinc-500 text-center">No spans available</p>
          ) : (
            spans.map((span) => (
              <button
                key={span.spanId}
                type="button"
                disabled={loading}
                onClick={() => onConfirm(span.spanId)}
                className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-zinc-800/60 transition-colors border-b border-zinc-800/40 last:border-0 focus:outline-none focus:bg-zinc-800/60"
              >
                <span className="num font-mono text-[10px] text-zinc-600 flex-shrink-0 w-20 truncate">
                  #{span.spanId.slice(0, 8)}
                </span>
                <span className="text-xs text-zinc-300 truncate flex-1">{span.name}</span>
              </button>
            ))
          )}
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
