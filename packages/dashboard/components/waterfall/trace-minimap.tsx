"use client";

import { useRef, useCallback, useState } from "react";
import type { SpanRow } from "@/lib/traces-schema";
import { getSpanCategory, SPAN_MINIMAP_COLOR } from "@/lib/span-colors";

// ─── Types ────────────────────────────────────────────────────────────────────

interface TraceMinimapProps {
  spans: SpanRow[];
  traceStartNs: bigint;
  traceDurationMs: number;
  /** Highlighted span ID (from hover in main waterfall) */
  highlightedSpanId?: string | null;
  /** Called when user clicks a rect — scrolls main waterfall to that span */
  onSpanClick?: (spanId: string) => void;
}

// ─── Component ────────────────────────────────────────────────────────────────

const MINIMAP_HEIGHT = 40;

export function TraceMinimap({
  spans,
  traceStartNs,
  traceDurationMs,
  highlightedSpanId,
  onSpanClick,
}: TraceMinimapProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [hoveredSpanId, setHoveredSpanId] = useState<string | null>(null);

  const traceDurationNs = BigInt(Math.max(traceDurationMs, 1)) * BigInt(1_000_000);

  const handleClick = useCallback(
    (spanId: string) => {
      onSpanClick?.(spanId);
    },
    [onSpanClick],
  );

  // Group spans into rows by category for Y placement
  const categories = Array.from(new Set(spans.map((s) => getSpanCategory(s.name, s.attributes as Record<string, unknown> | null))));
  const catIndex = new Map(categories.map((c, i) => [c, i]));
  const rowHeight = categories.length > 0 ? MINIMAP_HEIGHT / categories.length : MINIMAP_HEIGHT;

  return (
    <div
      className="relative w-full overflow-hidden bg-zinc-950 border border-zinc-800 rounded-sm"
      style={{ height: MINIMAP_HEIGHT }}
      aria-label="Trace minimap"
      role="img"
    >
      <svg
        ref={svgRef}
        width="100%"
        height={MINIMAP_HEIGHT}
        className="w-full"
        style={{ display: "block" }}
        aria-hidden="true"
      >
        {spans.map((span) => {
          const startNs = span.startNs ?? traceStartNs;
          const durNs =
            span.startNs != null && span.endNs != null
              ? span.endNs - span.startNs
              : span.durationMs != null
                ? BigInt(span.durationMs) * BigInt(1_000_000)
                : BigInt(0);

          const xPct =
            Number(((startNs - traceStartNs) * BigInt(10000)) / traceDurationNs) / 100;
          const wPct = Math.max(
            0.3,
            Number((durNs * BigInt(10000)) / traceDurationNs) / 100,
          );

          const cat = getSpanCategory(span.name, span.attributes as Record<string, unknown> | null);
          const catRow = catIndex.get(cat) ?? 0;
          const y = catRow * rowHeight + rowHeight * 0.15;
          const h = rowHeight * 0.7;

          const isHighlighted = span.spanId === highlightedSpanId || span.spanId === hoveredSpanId;

          return (
            <rect
              key={span.spanId}
              x={`${xPct}%`}
              y={y}
              width={`${wPct}%`}
              height={h}
              rx={1}
              fill={SPAN_MINIMAP_COLOR[cat]}
              opacity={isHighlighted ? 1 : 0.55}
              style={{ cursor: "pointer", transition: "opacity 0.1s" }}
              onClick={() => handleClick(span.spanId)}
              onMouseEnter={() => setHoveredSpanId(span.spanId)}
              onMouseLeave={() => setHoveredSpanId(null)}
              role="button"
              aria-label={`Span ${span.name}`}
            />
          );
        })}
      </svg>

      {/* Timeline tick marks */}
      <div className="absolute bottom-0 left-0 right-0 flex justify-between px-1 pointer-events-none">
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
          const ms = frac * traceDurationMs;
          const label = ms < 1000 ? `${ms.toFixed(0)}ms` : `${(ms / 1000).toFixed(1)}s`;
          return (
            <span key={frac} className="text-[9px] text-zinc-700 font-mono">
              {label}
            </span>
          );
        })}
      </div>
    </div>
  );
}
