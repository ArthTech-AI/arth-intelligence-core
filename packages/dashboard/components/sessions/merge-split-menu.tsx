"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import type { SessionSegmentRow, SpanRow } from "@/lib/sessions-shared";
import {
  mergeSegments,
  splitSegment,
  fetchSegmentDetail,
} from "@/lib/sessions-shared";
import { MergeWarningModal } from "./merge-warning-modal";
import { SplitSpanModal } from "./split-span-modal";

// ─── Toast ────────────────────────────────────────────────────────────────────

interface ToastProps {
  message: string;
  variant: "error" | "success";
  onDismiss: () => void;
}

function Toast({ message, variant, onDismiss }: ToastProps) {
  useEffect(() => {
    const id = setTimeout(onDismiss, 4000);
    return () => clearTimeout(id);
  }, [onDismiss]);

  const cls =
    variant === "error"
      ? "bg-rose-500/10 border-rose-500/30 text-rose-400"
      : "bg-emerald-500/10 border-emerald-500/30 text-emerald-400";

  return (
    <div
      className={`fixed bottom-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-sm border text-xs shadow-lg backdrop-blur-sm ${cls}`}
      role="alert"
      aria-live="assertive"
    >
      {message}
    </div>
  );
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface MergeSplitMenuProps {
  sessionId: string;
  segment: SessionSegmentRow;
  allSegments: SessionSegmentRow[];
  onMutationSuccess?: () => void;
}

type ModalState =
  | { type: "none" }
  | { type: "merge-warning"; warning: string; fromIdx: number; toIdx: number }
  | { type: "split"; spans: SpanRow[] };

type ToastState = { message: string; variant: "error" | "success" } | null;

// ─── Component ────────────────────────────────────────────────────────────────

export function MergeSplitMenu({
  sessionId,
  segment,
  allSegments,
  onMutationSuccess,
}: MergeSplitMenuProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [modal, setModal] = useState<ModalState>({ type: "none" });
  const [toast, setToast] = useState<ToastState>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  const hasPrevious = allSegments.some((s) => s.segmentIdx === segment.segmentIdx - 1);
  const hasNext = allSegments.some((s) => s.segmentIdx === segment.segmentIdx + 1);

  // Close menu on outside click
  useEffect(() => {
    if (!open) return;
    function handle(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [open]);

  const showToast = useCallback((message: string, variant: "error" | "success") => {
    setToast({ message, variant });
  }, []);

  const handleMerge = useCallback(
    async (fromIdx: number, toIdx: number) => {
      setLoading(true);
      setOpen(false);
      try {
        const result = await mergeSegments(sessionId, fromIdx, toIdx);
        if (result.warning) {
          setModal({ type: "merge-warning", warning: result.warning, fromIdx, toIdx });
        } else {
          showToast("Segments merged", "success");
          onMutationSuccess?.();
          router.refresh();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes("adjacent")) {
          showToast("Can only merge adjacent segments", "error");
        } else {
          showToast(`Merge failed: ${msg}`, "error");
        }
      } finally {
        setLoading(false);
      }
    },
    [sessionId, router, onMutationSuccess, showToast],
  );

  const handleMergeConfirm = useCallback(async () => {
    if (modal.type !== "merge-warning") return;
    const { fromIdx, toIdx } = modal;
    setModal({ type: "none" });
    setLoading(true);
    try {
      await mergeSegments(sessionId, fromIdx, toIdx);
      showToast("Segments merged", "success");
      onMutationSuccess?.();
      router.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Merge failed: ${msg}`, "error");
    } finally {
      setLoading(false);
    }
  }, [modal, sessionId, router, onMutationSuccess, showToast]);

  const handleSplitOpen = useCallback(async () => {
    setOpen(false);
    setLoading(true);
    try {
      const detail = await fetchSegmentDetail(sessionId, segment.segmentIdx);
      const spans = detail?.spans ?? [];
      setModal({ type: "split", spans });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Could not load spans: ${msg}`, "error");
    } finally {
      setLoading(false);
    }
  }, [sessionId, segment.segmentIdx, showToast]);

  const handleSplitConfirm = useCallback(
    async (spanId: string) => {
      setModal({ type: "none" });
      setLoading(true);
      try {
        await splitSegment(sessionId, segment.segmentIdx, spanId);
        showToast("Segment split", "success");
        onMutationSuccess?.();
        router.refresh();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Split failed: ${msg}`, "error");
      } finally {
        setLoading(false);
      }
    },
    [sessionId, segment.segmentIdx, router, onMutationSuccess, showToast],
  );

  return (
    <>
      <div ref={menuRef} className="relative">
        {/* 3-dot trigger button */}
        <button
          type="button"
          disabled={loading}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setOpen((v) => !v);
          }}
          className="flex items-center justify-center w-6 h-6 rounded-sm text-zinc-600 hover:text-zinc-300 hover:bg-zinc-800 transition-colors focus:outline-none focus:ring-1 focus:ring-indigo-500/20"
          aria-label="Segment actions"
          aria-expanded={open}
          aria-haspopup="menu"
        >
          <span className="text-xs leading-none">⋯</span>
        </button>

        {/* Dropdown */}
        {open && (
          <div
            className="absolute right-0 top-7 z-40 w-44 bg-zinc-900 border border-zinc-700 rounded-sm shadow-xl py-1"
            role="menu"
            aria-label="Segment actions"
          >
            {hasPrevious && (
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.preventDefault();
                  handleMerge(segment.segmentIdx - 1, segment.segmentIdx);
                }}
                className="w-full text-left px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 transition-colors"
              >
                Merge with previous
              </button>
            )}
            {hasNext && (
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.preventDefault();
                  handleMerge(segment.segmentIdx, segment.segmentIdx + 1);
                }}
                className="w-full text-left px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 transition-colors"
              >
                Merge with next
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.preventDefault();
                handleSplitOpen();
              }}
              className="w-full text-left px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 transition-colors"
            >
              Split here…
            </button>
          </div>
        )}
      </div>

      {/* Modals */}
      {modal.type === "merge-warning" && (
        <MergeWarningModal
          warning={modal.warning}
          onConfirm={handleMergeConfirm}
          onCancel={() => setModal({ type: "none" })}
        />
      )}
      {modal.type === "split" && (
        <SplitSpanModal
          spans={modal.spans}
          onConfirm={handleSplitConfirm}
          onCancel={() => setModal({ type: "none" })}
          loading={loading}
        />
      )}

      {/* Toast */}
      {toast && (
        <Toast
          message={toast.message}
          variant={toast.variant}
          onDismiss={() => setToast(null)}
        />
      )}
    </>
  );
}
