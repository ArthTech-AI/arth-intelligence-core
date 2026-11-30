"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { SpanWaterfall } from "@/components/waterfall/span-waterfall";
import type { SessionAgentDag } from "@/lib/queries-agent-dag";
import type { SpanRow } from "@/lib/traces-schema";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

interface TraceSummary {
  traceId: string;
  spanCount: number;
  durationMs: number;
  costUsd: number;
  labels: string[];
}

interface FetchedTrace {
  traceId: string;
  traceDurationMs: number;
  traceStartNs: bigint;
  spans: SpanRow[];
  nextCursor: number | null;
  totalSpanCount: number;
}

interface ApiSpan extends Omit<SpanRow, "startNs" | "endNs"> {
  startNs: string | null;
  endNs: string | null;
}

interface ApiTracePage {
  traceId: string;
  traceDurationMs: number;
  traceStartNs: string;
  spans: ApiSpan[];
  nextCursor: number | null;
  totalSpanCount: number;
}

// #253: cap the initial fetch — a 1,900-span live trace no longer ships its
// whole span list on first paint. "Load more" pages the rest in on demand.
const TRACE_SPANS_PAGE_LIMIT = 200;

function parseApiSpans(spans: ApiSpan[]): SpanRow[] {
  return spans.map((s) => ({
    ...s,
    startNs: s.startNs ? BigInt(s.startNs) : null,
    endNs: s.endNs ? BigInt(s.endNs) : null,
  })) as SpanRow[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatCost(usd: number): string {
  return _formatCost(usd);
}

function buildTraceSummaries(dag: SessionAgentDag): TraceSummary[] {
  const map = new Map<string, TraceSummary>();
  for (const node of dag.nodes) {
    if (!node.traceId) continue;
    const existing = map.get(node.traceId);
    if (existing) {
      existing.spanCount += node.spanCount;
      existing.durationMs += node.durationMs;
      existing.costUsd += node.costUsd ?? 0;
      if (existing.labels.length < 3 && !existing.labels.includes(node.label)) existing.labels.push(node.label);
    } else {
      map.set(node.traceId, {
        traceId: node.traceId,
        spanCount: node.spanCount,
        durationMs: node.durationMs,
        costUsd: node.costUsd ?? 0,
        labels: [node.label],
      });
    }
  }
  return Array.from(map.values());
}

// ─── Component ────────────────────────────────────────────────────────────────

export interface TraceTabProps {
  dag: SessionAgentDag;
  initialTraceId?: string | null;
  onTraceChange?: (traceId: string) => void;
  /** Deep-link: when the session belongs to a run, display "Part of run #X" pill */
  runId?: string | null;
}

export function TraceTab({ dag, initialTraceId, onTraceChange, runId }: TraceTabProps) {
  const traces = useMemo(() => buildTraceSummaries(dag), [dag]);

  const defaultTraceId = initialTraceId ?? traces[0]?.traceId ?? null;
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(defaultTraceId);
  const [fetched, setFetched] = useState<FetchedTrace | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sync selection if prop changes
  useEffect(() => {
    if (initialTraceId && initialTraceId !== selectedTraceId) {
      setSelectedTraceId(initialTraceId);
    }
  }, [initialTraceId]);

  // First page — resets whenever the selected trace changes.
  useEffect(() => {
    if (!selectedTraceId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setFetched(null);
    fetch(`/api/traces/${selectedTraceId}?limit=${TRACE_SPANS_PAGE_LIMIT}`)
      .then((r) => {
        if (!r.ok) throw new Error(`${r.status}`);
        return r.json();
      })
      .then((data: ApiTracePage) => {
        if (cancelled) return;
        setFetched({
          traceId: data.traceId,
          traceDurationMs: data.traceDurationMs,
          traceStartNs: BigInt(data.traceStartNs),
          spans: parseApiSpans(data.spans),
          nextCursor: data.nextCursor,
          totalSpanCount: data.totalSpanCount,
        });
      })
      .catch((e: Error) => {
        if (cancelled) return;
        setError(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTraceId]);

  function handleSelect(traceId: string) {
    setSelectedTraceId(traceId);
    onTraceChange?.(traceId);
  }

  function loadMore() {
    if (!fetched || fetched.nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    fetch(`/api/traces/${fetched.traceId}?limit=${TRACE_SPANS_PAGE_LIMIT}&cursor=${fetched.nextCursor}`)
      .then((r) => {
        if (!r.ok) throw new Error(`${r.status}`);
        return r.json();
      })
      .then((data: ApiTracePage) => {
        setFetched((prev) =>
          prev
            ? {
                ...prev,
                spans: [...prev.spans, ...parseApiSpans(data.spans)],
                nextCursor: data.nextCursor,
              }
            : prev,
        );
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoadingMore(false));
  }

  if (traces.length === 0) {
    return (
      <div className="rounded-md border border-zinc-800 bg-zinc-900/40 p-6 text-center">
        <p className="text-sm text-zinc-400">No traces in this session.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Deep-link: "Part of run #X" pill (US-6 / plan item 20) */}
      {runId && (
        <div className="flex items-center gap-2">
          <Link
            href={`/runs/${encodeURIComponent(runId)}`}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-sm bg-indigo-950/30 border border-indigo-800 text-xs text-indigo-400 hover:text-indigo-300 transition-colors"
            aria-label={`View orchestrate run ${runId.slice(0, 8)}`}
            data-testid="run-deep-link-pill"
          >
            <span aria-hidden="true">&#8618;</span>
            Part of run #{runId.slice(0, 8)}&hellip;
          </Link>
        </div>
      )}
      {/* Trace selector — chip strip */}
      <div className="flex items-center gap-2 flex-wrap" role="tablist" aria-label="Trace selector">
        <span className="text-[11px] uppercase tracking-wider text-zinc-500 mr-2">
          {traces.length} trace{traces.length === 1 ? "" : "s"} in session:
        </span>
        {traces.map((t) => {
          const active = t.traceId === selectedTraceId;
          return (
            <button
              key={t.traceId}
              role="tab"
              aria-selected={active}
              onClick={() => handleSelect(t.traceId)}
              className={`inline-flex items-center gap-2 px-2 py-1 rounded-sm border text-[11px] font-mono transition-colors ${
                active
                  ? "bg-indigo-500/15 border-indigo-500/40 text-indigo-200"
                  : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
              }`}
              title={`${t.spanCount} spans · ${formatDuration(t.durationMs)} · ${legacyText(formatCost(t.costUsd))}`}
            >
              <span>#{t.traceId.slice(0, 8)}</span>
              <span className="text-[10px] text-zinc-500 tabular-nums">
                {t.spanCount}sp · {formatDuration(t.durationMs)}
              </span>
            </button>
          );
        })}
      </div>

      {/* Selected trace metadata + standalone-page pivot */}
      {selectedTraceId && (
        <div className="flex items-center gap-3 px-1 text-[11px] text-zinc-400">
          <span>
            Viewing trace <span className="font-mono text-zinc-300">#{selectedTraceId.slice(0, 8)}</span>
          </span>
          <Link
            href={`/traces/${selectedTraceId}`}
            className="text-indigo-400 hover:text-indigo-300 transition-colors"
          >
            ↗ Open in standalone page
          </Link>
        </div>
      )}

      {/* Embedded waterfall */}
      <div className="rounded-md border border-zinc-800 bg-zinc-950 overflow-hidden">
        {loading && (
          <div className="flex items-center justify-center py-12">
            <p className="text-xs text-zinc-500">Loading spans…</p>
          </div>
        )}
        {error && !loading && (
          <div className="flex items-center justify-center py-12">
            <p className="text-xs text-red-400">Failed to load: {error}</p>
          </div>
        )}
        {fetched && !loading && !error && (
          <>
            <SpanWaterfall
              spans={fetched.spans}
              traceDurationMs={fetched.traceDurationMs}
              traceStartNs={fetched.traceStartNs}
            />
            {fetched.nextCursor !== null && (
              <div className="flex items-center justify-center py-3 border-t border-zinc-800/60">
                <button
                  type="button"
                  onClick={loadMore}
                  disabled={loadingMore}
                  className="text-[11px] text-indigo-400 hover:text-indigo-300 disabled:opacity-50 disabled:cursor-wait transition-colors"
                >
                  {loadingMore
                    ? "Loading…"
                    : `Load more (${Math.max(0, fetched.totalSpanCount - fetched.spans.length)} remaining)`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
