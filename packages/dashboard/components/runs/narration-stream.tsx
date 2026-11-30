/**
 * narration-stream.tsx — Chronological activity timeline for a run.
 *
 * DS-2:  Narrator strip is the live surface; narrator beats in this feed are
 *        log-density collapsed lines.
 * DS-3:  Auto-scrolls to bottom on new events; responds to arth:run:awaiting
 *        event to pulse/scroll to blocking elements.
 * DS-9:  resync_marker events render as an auto-dismissing "Reconnected" banner
 *        above the stream, NOT as a NarrationCard.
 *
 * Accepts either pre-loaded DB narration rows (server render) or live events
 * from useRunStream. In practice run-detail.tsx passes live events.
 */

"use client";

import { useEffect, useRef, useState } from "react";
import { NarrationCard } from "./narration-card";
import type { NarrationKind } from "./run-tokens";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface NarrationRow {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  seq: number;
  createdAt: string;
}

interface NarrationStreamProps {
  rows: NarrationRow[];
  /** When true, auto-scrolls to the latest entry */
  autoScroll?: boolean;
  /** Latest narrator text for the live narrator strip (DS-2) */
  narratorText?: string | null;
  /** Whether narrator is unavailable (EC-8) */
  narratorUnavailable?: boolean;
}

// ─── Reconnect banner (DS-9) ──────────────────────────────────────────────────

function ReconnectedBanner({ onDismiss }: { onDismiss: () => void }) {
  useEffect(() => {
    const id = setTimeout(onDismiss, 4000);
    return () => clearTimeout(id);
  }, [onDismiss]);

  return (
    <div
      className="flex items-center gap-2 px-3 py-1.5 bg-emerald-950/30 border border-emerald-800 rounded-sm text-xs text-emerald-400"
      role="status"
      aria-live="polite"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
      Reconnected
      <button
        className="ml-auto text-emerald-600 hover:text-emerald-400"
        onClick={onDismiss}
        aria-label="Dismiss reconnected banner"
      >
        &#10005;
      </button>
    </div>
  );
}

// ─── Narrator strip (DS-2) ───────────────────────────────────────────────────

function NarratorStrip({ text, unavailable }: { text: string | null | undefined; unavailable: boolean }) {
  if (!text && !unavailable) return null;
  return (
    <div
      className="sticky top-0 z-10 flex items-center gap-2 px-3 py-2 bg-zinc-950/90 border-b border-zinc-800 backdrop-blur-sm"
      role="status"
      aria-live="polite"
      aria-label="Narrator"
    >
      <span className="text-xs font-mono text-zinc-600 flex-shrink-0">&#9654;</span>
      {unavailable ? (
        <span className="text-xs text-zinc-600 italic">Narrator unavailable</span>
      ) : (
        <span className="text-xs text-zinc-300 italic">{text}</span>
      )}
    </div>
  );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export function NarrationStream({ rows, autoScroll = true, narratorText, narratorUnavailable = false }: NarrationStreamProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const [showReconnected, setShowReconnected] = useState(false);

  // Listen for resync events from useRunStream (DS-9)
  useEffect(() => {
    function handleResync() {
      setShowReconnected(true);
    }
    window.addEventListener("arth:run:resync", handleResync);
    return () => window.removeEventListener("arth:run:resync", handleResync);
  }, []);

  // Auto-scroll on new rows (DS-3)
  useEffect(() => {
    if (!autoScroll) return;
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [rows.length, autoScroll]);

  // Filter out resync_marker rows — rendered as banner, not cards (DS-9)
  const visibleRows = rows.filter((r) => r.kind !== "resync_marker");

  const isValidKind = (k: string): k is NarrationKind => {
    return [
      "mode_line",
      "ladder",
      "escalation",
      "narrator",
      "system",
      "error",
      "inject_ack",
      "auxiliary",
    ].includes(k);
  };

  return (
    <div className="space-y-0.5" data-testid="narration-stream">
      <NarratorStrip text={narratorText} unavailable={narratorUnavailable} />

      {showReconnected && (
        <ReconnectedBanner onDismiss={() => setShowReconnected(false)} />
      )}

      {visibleRows.length === 0 && (
        <div className="px-3 py-6 text-center text-xs text-zinc-600">
          Waiting for activity&hellip;
        </div>
      )}

      {/* A11y: role="log" (WCAG APG) — implies live region with appropriate SR batching.
           Replaces aria-live="polite" which caused announcement storm on rapid events. */}
      <ul
        role="log"
        aria-label="Mission activity stream"
        className="list-none m-0 p-0 space-y-0.5"
      >
        {visibleRows.map((row) => {
          if (!isValidKind(row.kind)) {
            // Unknown kind: render as system/log fallback (graceful degradation per parser spec)
            return (
              <li key={row.id} className="px-2 py-1 font-mono text-xs text-zinc-600">
                {String(row.payload["text"] ?? row.kind)}
              </li>
            );
          }
          return (
            <li key={row.id}>
              <NarrationCard
                kind={row.kind}
                payload={row.payload}
                seq={row.seq}
                createdAt={row.createdAt}
              />
            </li>
          );
        })}
      </ul>

      <div ref={bottomRef} aria-hidden="true" />
    </div>
  );
}
