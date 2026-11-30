"use client";

// ─── DropMarkerButton — T16 ───────────────────────────────────────────────────
// Button + label input modal for dropping a mid-session marker annotation.
// US-3: POSTs to /api/markers/:sessionId with {label, timestamp_ns?}
// EC-4: 404 → inline error toast, modal stays open (NOT a hard redirect).

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

interface DropMarkerButtonProps {
  sessionId: string;
  /** Whether the session is currently live (active). Affects button copy + tooltip. */
  live?: boolean;
  /** For non-live sessions: timestamp_ns to place the marker at (e.g., session's last span end_ns). */
  defaultTimestampNs?: string;
}

type SubmitState = "idle" | "loading" | "success" | "error";

export function DropMarkerButton({ sessionId, live = true, defaultTimestampNs }: DropMarkerButtonProps) {
  const [modalOpen, setModalOpen] = useState(false);

  const label = "Drop marker";
  const tooltip = live
    ? "Drop a marker at the current timestamp"
    : "Annotate this session — marker will appear at the session's last activity";

  return (
    <>
      <button
        type="button"
        onClick={() => setModalOpen(true)}
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-sm border bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800 transition-colors duration-150 focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
        data-testid="drop-marker-btn"
        title={tooltip}
      >
        <span aria-hidden="true" className="text-amber-400">◆</span>
        {label}
      </button>

      {modalOpen && (
        <DropMarkerModal
          sessionId={sessionId}
          defaultTimestampNs={defaultTimestampNs}
          onClose={() => setModalOpen(false)}
        />
      )}
    </>
  );
}

// ─── DropMarkerModal ──────────────────────────────────────────────────────────

interface DropMarkerModalProps {
  sessionId: string;
  defaultTimestampNs?: string;
  onClose: () => void;
}

function DropMarkerModal({ sessionId, defaultTimestampNs, onClose }: DropMarkerModalProps) {
  const router = useRouter();
  const [label, setLabel] = useState("");
  const [submitState, setSubmitState] = useState<SubmitState>("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Close on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // FIX-C: guard against double-submit from rapid Enter presses
    if (submitState === "loading" || submitState === "success") return;
    if (!label.trim()) return;

    setSubmitState("loading");
    setErrorMsg(null);

    try {
      const res = await fetch(`/api/markers/${sessionId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: label.trim(),
          ...(defaultTimestampNs ? { timestamp_ns: defaultTimestampNs } : {}),
        }),
      });

      if (res.status === 404) {
        // EC-4: 404 → inline error toast, modal stays open
        const body = await res.json().catch(() => ({ error: "Session not found" }));
        setErrorMsg(body.error ?? "Session not found");
        setSubmitState("error");
        return;
      }

      if (res.status === 502) {
        const body = await res.json().catch(() => ({ error: "Engine unavailable" }));
        setErrorMsg(body.error ?? "Engine unavailable — try again");
        setSubmitState("error");
        return;
      }

      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        setErrorMsg(body.error ?? `Unexpected error (${res.status})`);
        setSubmitState("error");
        return;
      }

      setSubmitState("success");
      // Refresh server components so the new marker appears on the DAG / timeline
      // without requiring a manual page reload or tab switch.
      router.refresh();
      // Auto-close after brief success flash
      setTimeout(() => onClose(), 800);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Network error");
      setSubmitState("error");
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Drop session marker"
      data-testid="drop-marker-modal"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full max-w-sm bg-zinc-950 border border-zinc-800 rounded-sm shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
          <div className="flex items-center gap-2">
            <span className="text-amber-400 text-sm" aria-hidden="true">◆</span>
            <h2 className="text-sm font-semibold text-zinc-100">Drop Marker</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-300 text-xs transition-colors"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <form
          onSubmit={(e) => { if (submitState === "loading" || submitState === "success") { e.preventDefault(); return; } handleSubmit(e); }}
          className="px-4 py-4 space-y-3"
        >
          <div>
            <label
              htmlFor="marker-label"
              className="block text-[10px] text-zinc-500 uppercase tracking-widest mb-1.5"
            >
              Marker label <span className="text-red-500">*</span>
            </label>
            <input
              ref={inputRef}
              id="marker-label"
              type="text"
              value={label}
              onChange={(e) => { setLabel(e.target.value); setErrorMsg(null); }}
              placeholder="e.g. skill-trigger, cost-spike"
              maxLength={200}
              disabled={submitState === "loading" || submitState === "success"}
              className="w-full bg-zinc-900 border border-zinc-800 rounded-sm px-3 py-2 text-xs text-zinc-100 placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-indigo-500/40 focus:border-indigo-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              data-testid="marker-label-input"
            />
          </div>

          {/* EC-4: inline error toast — modal stays open */}
          {submitState === "error" && errorMsg && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-sm text-xs text-red-400"
              data-testid="marker-error-toast"
            >
              <span className="flex-shrink-0 mt-0.5" aria-hidden="true">✕</span>
              <span>{errorMsg}</span>
            </div>
          )}

          {submitState === "success" && (
            <div
              role="status"
              className="flex items-center gap-2 px-3 py-2 bg-emerald-500/10 border border-emerald-500/20 rounded-sm text-xs text-emerald-400"
              data-testid="marker-success-toast"
            >
              <span aria-hidden="true">✓</span>
              Marker dropped — appears on timeline shortly.
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 border border-zinc-800 hover:border-zinc-700 rounded-sm transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!label.trim() || submitState === "loading" || submitState === "success"}
              className={`px-3 py-1.5 text-xs rounded-sm border transition-colors font-medium ${
                submitState === "loading"
                  ? "bg-zinc-800 border-zinc-700 text-zinc-500 cursor-not-allowed"
                  : !label.trim()
                    ? "bg-zinc-800 border-zinc-700 text-zinc-600 cursor-not-allowed"
                    : "bg-indigo-600 hover:bg-indigo-500 border-indigo-500 text-white"
              }`}
              data-testid="marker-submit-btn"
            >
              {submitState === "loading" ? "Dropping…" : "Drop marker"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
