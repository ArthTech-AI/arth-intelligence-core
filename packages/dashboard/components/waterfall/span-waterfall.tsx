"use client";

import { useState, useCallback, useRef, useId, useMemo } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { SpanRow } from "@/lib/traces-schema";
import { SpanDetail } from "./span-detail";
import { SpanTooltip } from "./span-tooltip";
import { TraceMinimap } from "./trace-minimap";
import {
  getSpanCategory,
  SPAN_BAR_CLASS,
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  CATEGORY_TEXT_CLASS,
  type SpanCategory,
} from "@/lib/span-colors";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SpanWaterfallProps {
  spans: SpanRow[];
  traceDurationMs: number;
  traceStartNs: bigint;
}

interface SpanGroup {
  category: SpanCategory;
  spans: SpanRow[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDurMs(ms: number | null, startNs: bigint | null, endNs: bigint | null): string {
  const durMs =
    ms ??
    (startNs != null && endNs != null
      ? Number(endNs - startNs) / 1_000_000
      : null);
  if (durMs == null) return "—";
  if (durMs < 1000) return `${durMs.toFixed(0)}ms`;
  return `${(durMs / 1000).toFixed(2)}s`;
}

function computeBar(
  span: SpanRow,
  traceStartNs: bigint,
  traceDurationMs: number,
): { left: number; width: number } {
  const durationMs = traceDurationMs > 0 ? traceDurationMs : 1;

  if (span.startNs != null) {
    const offsetMs = Number(span.startNs - traceStartNs) / 1_000_000;
    const durMs =
      span.durationMs ??
      (span.endNs != null
        ? Number(span.endNs - span.startNs) / 1_000_000
        : 0);
    return {
      left: Math.max(0, Math.min((offsetMs / durationMs) * 100, 100)),
      width: Math.max(0.5, Math.min((durMs / durationMs) * 100, 100)),
    };
  }

  // No nanosecond timestamps — fill bar to durationMs proportion
  if (span.durationMs != null) {
    return {
      left: 0,
      width: Math.max(0.5, Math.min((span.durationMs / durationMs) * 100, 100)),
    };
  }

  return { left: 0, width: 2 };
}

function groupSpans(spans: SpanRow[]): SpanGroup[] {
  const map = new Map<SpanCategory, SpanRow[]>();
  for (const cat of CATEGORY_ORDER) {
    map.set(cat, []);
  }

  for (const span of spans) {
    const cat = getSpanCategory(span.name, span.attributes as Record<string, unknown> | null);
    // "tool-err" and "tool" render in the same swimlane
    const key: SpanCategory = cat === "tool-err" ? "tool" : cat;
    map.get(key)!.push(span);
  }

  const result: SpanGroup[] = [];
  for (const cat of CATEGORY_ORDER) {
    if (cat === "tool-err") continue; // merged into "tool"
    const catSpans = map.get(cat)!;
    if (catSpans.length > 0) {
      result.push({ category: cat, spans: catSpans });
    }
  }
  return result;
}

// ─── Windowed row model (#253) ────────────────────────────────────────────────
// A single flat row list spanning every swimlane lets one virtualizer window
// the whole waterfall (headers + spans together) instead of mounting every
// row up front. Collapsed swimlanes simply contribute zero span rows.

type VirtualRow =
  | { kind: "header"; category: SpanCategory; count: number }
  | { kind: "span"; span: SpanRow; category: SpanCategory };

function buildVirtualRows(groups: SpanGroup[], collapsed: ReadonlySet<SpanCategory>): VirtualRow[] {
  const rows: VirtualRow[] = [];
  for (const group of groups) {
    rows.push({ kind: "header", category: group.category, count: group.spans.length });
    if (!collapsed.has(group.category)) {
      for (const span of group.spans) {
        rows.push({ kind: "span", span, category: group.category });
      }
    }
  }
  return rows;
}

// Size estimates for the virtualizer — refined per-row via ResizeObserver
// (measureElement) once each row actually mounts and expands/collapses.
const HEADER_ROW_ESTIMATE = 33;
const SPAN_ROW_ESTIMATE = 29;
// Fixed scroll viewport so the virtualizer has a bounded container to
// measure against — roughly 18-20 collapsed rows before scrolling kicks in.
const SCROLL_VIEWPORT_MAX_HEIGHT = 560;

// ─── Span Row ─────────────────────────────────────────────────────────────────

interface SpanRowItemProps {
  span: SpanRow;
  traceStartNs: bigint;
  traceDurationMs: number;
  expanded: boolean;
  onToggle: () => void;
  onScrollToParent?: (id: string) => void;
}

function SpanRowItem({
  span,
  traceStartNs,
  traceDurationMs,
  expanded,
  onToggle,
  onScrollToParent,
}: SpanRowItemProps) {
  const [showTooltip, setShowTooltip] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const barId = useId();

  const { left, width } = computeBar(span, traceStartNs, traceDurationMs);
  const cat = getSpanCategory(span.name, span.attributes as Record<string, unknown> | null);
  const barClass = SPAN_BAR_CLASS[cat];
  const durStr = formatDurMs(span.durationMs, span.startNs, span.endNs);
  const isFailure = cat === "tool-err";

  const displayName = (span.attributes as Record<string, unknown> | null)?.["task.subject"] as string | undefined
    ?? (span.attributes as Record<string, unknown> | null)?.["agent.name"] as string | undefined
    ?? span.name;

  return (
    <div>
      {/* Row */}
      <div
        ref={anchorRef as React.RefObject<HTMLDivElement>}
        className="flex items-center gap-2 py-1 px-3 hover:bg-zinc-800/40 transition-colors duration-100 cursor-pointer focus:outline-none focus:bg-zinc-800/60 focus:ring-1 focus:ring-indigo-500/30"
        tabIndex={0}
        role="treeitem"
        aria-expanded={expanded}
        aria-label={`${span.name} ${durStr}`}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
        onMouseEnter={() => setShowTooltip(true)}
        onMouseLeave={() => setShowTooltip(false)}
        onFocus={() => setShowTooltip(true)}
        onBlur={() => setShowTooltip(false)}
      >
        {/* Name */}
        <span className="text-xs text-zinc-300 flex-1 min-w-0 truncate" id={barId}>
          {displayName}
        </span>

        {/* Failure badge */}
        {isFailure && (
          <span
            className="inline-flex items-center justify-center h-4 w-4 rounded-full bg-rose-500/20 border border-rose-500/30 text-rose-400 text-[9px] font-bold flex-shrink-0"
            aria-label="Error"
            title="Tool failure"
          >
            !
          </span>
        )}

        {/* Duration */}
        <span className="num text-[10px] text-zinc-500 flex-shrink-0 w-14 text-right">
          {durStr}
        </span>

        {/* Bar area */}
        <div className="relative w-40 flex-shrink-0 h-5 flex items-center" aria-describedby={barId}>
          <div
            className={`absolute h-3 rounded-sm ${barClass} transition-opacity duration-100`}
            style={{
              left: `${left}%`,
              width: `${width}%`,
              transform: "translate3d(0,0,0)",
            }}
          />
        </div>
      </div>

      {/* Expanded detail */}
      <div className={`waterfall-row-content ${expanded ? "expanded" : ""}`}>
        <div>
          <SpanDetail
            span={span}
            onScrollToParent={onScrollToParent}
          />
        </div>
      </div>

      {/* Tooltip */}
      <SpanTooltip
        span={span}
        traceStartNs={traceStartNs}
        anchorRef={anchorRef as React.RefObject<HTMLElement | null>}
        visible={showTooltip && !expanded}
      />
    </div>
  );
}

// ─── Swimlane header row ────────────────────────────────────────────────────

interface SwimlaneHeaderProps {
  category: SpanCategory;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
}

function SwimlaneHeader({ category, count, collapsed, onToggle }: SwimlaneHeaderProps) {
  const textClass = CATEGORY_TEXT_CLASS[category];
  const label = CATEGORY_LABEL[category];

  return (
    <button
      className="w-full flex items-center gap-3 px-3 py-1.5 hover:bg-zinc-800/30 transition-colors duration-100 focus:outline-none focus:ring-1 focus:ring-indigo-500/20 border-b border-zinc-800/60"
      onClick={onToggle}
      aria-expanded={!collapsed}
      aria-label={`${label} swimlane — ${count} spans`}
    >
      {/* Chevron */}
      <span className="text-zinc-600 text-[10px] w-3 flex-shrink-0">
        {collapsed ? "›" : "⌄"}
      </span>

      {/* Category label */}
      <span className={`text-[10px] font-medium uppercase tracking-wider ${textClass}`}>
        {label}
      </span>

      {/* Count */}
      <span className="num text-[10px] text-zinc-500 ml-1">
        {count}
      </span>

      {/* Right spacer for the bar area */}
      <div className="flex-1" />
      <div className="w-40 flex-shrink-0" />
    </button>
  );
}

// ─── Main waterfall ───────────────────────────────────────────────────────────

export function SpanWaterfall({ spans, traceDurationMs, traceStartNs }: SpanWaterfallProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [highlightedSpanId, setHighlightedSpanId] = useState<string | null>(null);
  const [collapsedCategories, setCollapsedCategories] = useState<Set<SpanCategory>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);

  const groups = useMemo(() => groupSpans(spans), [spans]);
  const virtualRows = useMemo(
    () => buildVirtualRows(groups, collapsedCategories),
    [groups, collapsedCategories],
  );

  // #253: window the row list — only rows near the viewport actually mount.
  // A 1,900-span trace used to render every row unconditionally; now it
  // renders ~20-30 at a time regardless of total span count.
  const virtualizer = useVirtualizer({
    count: virtualRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      virtualRows[index]?.kind === "header" ? HEADER_ROW_ESTIMATE : SPAN_ROW_ESTIMATE,
    overscan: 12,
  });

  const toggleSpan = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const toggleCategory = useCallback((category: SpanCategory) => {
    setCollapsedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  }, []);

  // Scroll to an arbitrary span by id — used by the minimap and "jump to
  // parent" links. Rows outside the virtualizer's window aren't mounted, so
  // this scrolls by INDEX (virtualizer.scrollToIndex) rather than DOM ref.
  const scrollToSpan = useCallback(
    (id: string) => {
      const owningGroup = groups.find((g) => g.spans.some((s) => s.spanId === id));
      let effectiveCollapsed = collapsedCategories;
      if (owningGroup && collapsedCategories.has(owningGroup.category)) {
        effectiveCollapsed = new Set(collapsedCategories);
        effectiveCollapsed.delete(owningGroup.category);
        setCollapsedCategories(effectiveCollapsed);
      }
      const rows = buildVirtualRows(groups, effectiveCollapsed);
      const idx = rows.findIndex((r) => r.kind === "span" && r.span.spanId === id);
      if (idx < 0) return;
      // Defer one frame so a just-expanded swimlane is reflected in the
      // virtualizer's row count before we ask it to scroll to `idx`.
      requestAnimationFrame(() => {
        virtualizer.scrollToIndex(idx, { align: "center" });
        setHighlightedSpanId(id);
        setTimeout(() => setHighlightedSpanId(null), 1500);
      });
    },
    [groups, collapsedCategories, virtualizer],
  );

  if (spans.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 space-y-4">
        <div className="w-12 h-12 rounded-full bg-zinc-900 border border-zinc-800 flex items-center justify-center">
          <span className="text-zinc-600 text-xl">⏱</span>
        </div>
        <p className="text-sm text-zinc-500 text-center max-w-sm">
          No spans recorded yet.{" "}
          <span className="text-zinc-400">
            Run a session with{" "}
            <code className="font-mono text-indigo-400">OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319</code>{" "}
            to capture the first one.
          </span>
        </p>
      </div>
    );
  }

  const items = virtualizer.getVirtualItems();

  return (
    <div className="space-y-3">
      {/* Minimap */}
      <TraceMinimap
        spans={spans}
        traceStartNs={traceStartNs}
        traceDurationMs={traceDurationMs}
        highlightedSpanId={highlightedSpanId}
        onSpanClick={scrollToSpan}
      />

      {/* Column headers */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-zinc-800 text-[9px] text-zinc-500 uppercase tracking-widest">
        <span className="text-[10px] w-3 flex-shrink-0" />
        <span className="text-[10px] flex-shrink-0 w-12" />
        <span className="flex-1">Span</span>
        <span className="w-14 text-right">Dur</span>
        <span className="w-40 flex-shrink-0">Timeline</span>
      </div>

      {/* Windowed rows */}
      <div
        ref={scrollRef}
        className="overflow-y-auto"
        style={{ maxHeight: SCROLL_VIEWPORT_MAX_HEIGHT }}
        role="tree"
        aria-label="Span waterfall"
        data-testid="span-waterfall-viewport"
      >
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {items.map((item) => {
            const row = virtualRows[item.index];
            if (!row) return null;
            return (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                data-testid={row.kind === "span" ? "waterfall-row" : "waterfall-header"}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${item.start}px)`,
                }}
              >
                {row.kind === "header" ? (
                  <SwimlaneHeader
                    category={row.category}
                    count={row.count}
                    collapsed={collapsedCategories.has(row.category)}
                    onToggle={() => toggleCategory(row.category)}
                  />
                ) : (
                  <SpanRowItem
                    span={row.span}
                    traceStartNs={traceStartNs}
                    traceDurationMs={traceDurationMs}
                    expanded={expandedIds.has(row.span.spanId)}
                    onToggle={() => toggleSpan(row.span.spanId)}
                    onScrollToParent={scrollToSpan}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {spans.length > 200 && (
        <p className="text-[10px] text-zinc-500 px-3 pb-2">
          {spans.length} spans loaded — rows are windowed, only the visible portion is rendered.
        </p>
      )}
    </div>
  );
}
