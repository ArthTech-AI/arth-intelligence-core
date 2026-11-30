"use client";

import { useEffect, useRef, useState } from "react";
import type { SpanRow } from "@/lib/traces-schema";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SpanTooltipProps {
  span: SpanRow;
  traceStartNs: bigint;
  /** Anchor element to position relative to */
  anchorRef: React.RefObject<HTMLElement | null>;
  visible: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDur(ms: number | null, startNs: bigint | null, endNs: bigint | null): string {
  const durMs =
    ms ??
    (startNs != null && endNs != null
      ? Number(endNs - startNs) / 1_000_000
      : null);
  if (durMs == null) return "—";
  if (durMs < 1000) return `${durMs.toFixed(0)}ms`;
  return `${(durMs / 1000).toFixed(2)}s`;
}

function formatOffset(startNs: bigint | null, traceStartNs: bigint): string {
  if (startNs == null) return "—";
  const offsetMs = Number(startNs - traceStartNs) / 1_000_000;
  if (offsetMs < 0) return "+0ms";
  if (offsetMs < 1000) return `+${offsetMs.toFixed(0)}ms`;
  return `+${(offsetMs / 1000).toFixed(2)}s`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function SpanTooltip({ span, traceStartNs, anchorRef, visible }: SpanTooltipProps) {
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useEffect(() => {
    if (!visible || !anchorRef.current || !tooltipRef.current) return;
    const rect = anchorRef.current.getBoundingClientRect();
    const tip = tooltipRef.current.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - tip.width / 2;
    // Clamp to viewport
    left = Math.max(8, Math.min(left, window.innerWidth - tip.width - 8));
    setPos({ top: rect.bottom + 6, left });
  }, [visible, anchorRef]);

  const attrs = span.attributes as Record<string, unknown> | null;

  // Pick top 3 most useful attributes
  const highlights: { key: string; value: string }[] = [];
  if (attrs) {
    const candidates = ["skill.name", "agent.name", "task.subject", "tool.name", "workflow.phase", "session.id"];
    for (const key of candidates) {
      if (attrs[key] != null) {
        highlights.push({ key: key.split(".").pop()!, value: String(attrs[key]) });
      }
      if (highlights.length >= 3) break;
    }
  }

  if (!visible) return null;

  return (
    <div
      ref={tooltipRef}
      role="tooltip"
      className="fixed z-50 pointer-events-none tooltip-in"
      style={{ top: pos.top, left: pos.left }}
    >
      <div className="bg-zinc-900 border border-zinc-700 rounded-sm shadow-xl px-3 py-2 min-w-[200px] max-w-[320px]">
        {/* Name */}
        <p className="text-xs font-medium text-zinc-100 truncate mb-1.5">{span.name}</p>

        {/* Duration + offset */}
        <div className="flex items-center gap-3 mb-1.5">
          <span className="text-[10px] text-zinc-500">
            dur <span className="num text-zinc-300">
              {formatDur(span.durationMs, span.startNs, span.endNs)}
            </span>
          </span>
          <span className="text-[10px] text-zinc-500">
            @ <span className="num text-zinc-300">
              {formatOffset(span.startNs, traceStartNs)}
            </span>
          </span>
        </div>

        {/* Top attributes */}
        {highlights.length > 0 && (
          <div className="space-y-0.5 border-t border-zinc-800 pt-1.5">
            {highlights.map(({ key, value }, i) => (
              <div key={`${key}-${i}`} className="flex gap-2 text-[10px]">
                <span className="text-zinc-500 shrink-0">{key}</span>
                <span className="text-zinc-300 truncate">{value}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
