"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── CostBreakdown — T15 ──────────────────────────────────────────────────────
// Query-source + model cost breakdown for claude-code sessions (US-4 / SC-6).
// EC-5: "attribution unavailable" placeholder when query_source is absent.
// SC-9 gating: this component is ONLY rendered when service_name === 'claude-code'.
// Toolkit sessions are NEVER affected.

interface SourceRow {
  query_source: string;    // "main" | "subagent" | "auxiliary" | "unknown"
  model: string | null;
  cost_usd: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  calls: number | null;
}

export interface CostBreakdownData {
  /** The session's service_name — MUST be 'claude-code' to render this component */
  service_name: string;
  /** Rows grouped by query_source + model */
  rows: SourceRow[];
}

interface CostBreakdownProps {
  data: CostBreakdownData;
}

// ─── Formatters ───────────────────────────────────────────────────────────────

function fmtCost(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  return _formatCost(v);
}

function fmtTokens(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return v.toFixed(0);
}

function fmtCount(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  return v.toFixed(0);
}

/** Sum that keeps "unknown" (null) distinct from a measured 0: null only when every value is null. */
function sumKnown(values: Array<number | null>): number | null {
  let out: number | null = null;
  for (const v of values) if (v !== null) out = (out ?? 0) + v;
  return out;
}

// Source badge styling
const SOURCE_STYLE: Record<string, string> = {
  main:      "text-indigo-300 bg-indigo-500/10 border-indigo-500/20",
  subagent:  "text-sky-300 bg-sky-500/10 border-sky-500/20",
  auxiliary: "text-amber-300 bg-amber-500/10 border-amber-500/20",
  unknown:   "text-zinc-400 bg-zinc-800 border-zinc-700",
};

function SourceBadge({ source }: { source: string }) {
  const cls = SOURCE_STYLE[source] ?? SOURCE_STYLE.unknown;
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] font-medium ${cls}`}
      title={
        source === "unknown"
          ? "query_source attribute absent — upgrade Claude Code to v1.x+ for per-source attribution"
          : source
      }
    >
      {source}
    </span>
  );
}

// ─── Model-only fallback ──────────────────────────────────────────────────────
// Rendered when the session has native cost (model + cost.usage) but NO query_source
// attribution (older Claude Code). Shows the real model breakdown, just without the
// main/subagent/auxiliary split — better than hiding the panel entirely.
function ModelOnlyBreakdown({
  rows,
  open,
  setOpen,
}: {
  rows: SourceRow[];
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const byModel = new Map<string, { cost: number; tin: number | null; tout: number | null; calls: number | null }>();
  for (const r of rows) {
    const key = r.model ?? "unknown model";
    const e = byModel.get(key) ?? { cost: 0, tin: null, tout: null, calls: null };
    e.cost += r.cost_usd ?? 0;
    e.tin = sumKnown([e.tin, r.tokens_in]);
    e.tout = sumKnown([e.tout, r.tokens_out]);
    e.calls = sumKnown([e.calls, r.calls]);
    byModel.set(key, e);
  }
  const models = Array.from(byModel.entries()).sort((a, b) => b[1].cost - a[1].cost);
  const grandTotal = models.reduce((s, [, v]) => s + v.cost, 0);
  const GRID = "grid grid-cols-[1fr_minmax(80px,auto)_minmax(80px,auto)_minmax(80px,auto)_minmax(60px,auto)] gap-0 px-4 py-2";

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden" data-testid="cost-breakdown-model-only">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={`group w-full flex items-center gap-3 px-4 py-3 text-left transition-colors ${open ? "bg-indigo-500/10 hover:bg-indigo-500/15" : "hover:bg-indigo-500/5"}`}
      >
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-indigo-400/40 bg-indigo-500/20 text-indigo-200 text-[10px] font-semibold group-hover:bg-indigo-500/30 group-hover:border-indigo-400/60 transition-colors flex-shrink-0" aria-hidden="true">
          <span className={`transition-transform duration-150 ${open ? "rotate-90" : ""}`}>▶</span>
          {open ? "Hide" : "Details"}
        </span>
        <span className="text-[10px] text-zinc-400 uppercase tracking-widest">Cost by model</span>
        <span className="text-xs text-zinc-100 tabular-nums font-mono font-semibold"><LegacyCost variant="full">{fmtCost(grandTotal)}</LegacyCost></span>
        {!open && (
          <span className="ml-auto hidden sm:flex items-center gap-1.5 text-[10px] text-zinc-500 tabular-nums">
            {models.length} model{models.length !== 1 ? "s" : ""}
          </span>
        )}
      </button>

      {open && (
        <>
          <div className={`hidden sm:${GRID} border-t border-b border-zinc-800/60 text-[9px] text-zinc-600 uppercase tracking-widest`}>
            <span>Model</span>
            <span className="text-right">Cost</span>
            <span className="text-right">Tokens in</span>
            <span className="text-right">Tokens out</span>
            <span className="text-right">Calls</span>
          </div>
          {models.map(([model, v]) => (
            <div key={model} className={`${GRID} border-t border-zinc-800/30`}>
              <span className="text-[10px] font-mono text-zinc-400 truncate">{model}</span>
              <span className="text-right text-[11px] text-zinc-300 tabular-nums font-mono"><LegacyCost>{fmtCost(v.cost)}</LegacyCost></span>
              <span className="text-right text-[11px] text-zinc-500 tabular-nums">{fmtTokens(v.tin)}</span>
              <span className="text-right text-[11px] text-zinc-500 tabular-nums">{fmtTokens(v.tout)}</span>
              <span className="text-right text-[11px] text-zinc-500 tabular-nums">{fmtCount(v.calls)}</span>
            </div>
          ))}
          <div className="px-4 py-2 border-t border-zinc-800/40 text-[10px] text-zinc-600 flex items-start gap-2">
            <span aria-hidden="true">○</span>
            <span title="Upgrade Claude Code to v1.x+ for per-source attribution">
              Per-source split (main / subagent / auxiliary) needs Claude Code v1.x+.
            </span>
          </div>
        </>
      )}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function CostBreakdown({ data }: CostBreakdownProps) {
  // Furled by default — this table is dense; a one-line summary suffices until
  // expanded. Declared before any early return to satisfy rules-of-hooks.
  const [open, setOpen] = useState(false);

  // Safety guard — should never be rendered for non-claude-code sessions,
  // but belt-and-suspenders per SC-9 requirements.
  if (data.service_name !== "claude-code") {
    return null;
  }

  // Drop degenerate noise rows: a model with no cost AND no calls is not real
  // spend — it's an artifact of the rollup grouping (e.g. a model name on a
  // lifecycle span). Showing "$0 / 0 calls" rows just confuses ("unknown model $0").
  const meaningfulRows = data.rows.filter(
    (r) => (r.cost_usd ?? 0) > 0 || (r.calls ?? 0) > 0,
  );

  // No native cost metrics at all for this session → nothing to break down.
  if (meaningfulRows.length === 0) {
    return (
      <div
        className="bg-zinc-900 border border-zinc-800 rounded-sm p-4"
        data-testid="cost-breakdown-unavailable"
      >
        <p className="text-[10px] text-zinc-500 uppercase tracking-widest mb-2">
          Cost by model
        </p>
        <div className="flex items-start gap-2 text-xs text-zinc-500">
          <span className="flex-shrink-0 mt-0.5" aria-hidden="true">○</span>
          <span>
            No native cost metrics for this session.{" "}
            <span
              title="Enable CLAUDE_CODE_ENABLE_TELEMETRY=1 so Claude Code emits cost + token metrics"
              className="underline decoration-dotted cursor-help"
            >
              Enable native OTEL
            </span>{" "}
            to see cost.
          </span>
        </div>
      </div>
    );
  }

  // Per-source attribution (main / subagent / auxiliary) needs Claude Code v1.x+.
  // When query_source is absent we STILL have model + cost from the native
  // cost.usage metric — so fall back to a model-only breakdown rather than hiding
  // the whole panel (the model dimension is real; only the source split is missing).
  const hasAttribution = meaningfulRows.some(
    (r) => r.query_source && r.query_source !== "unknown",
  );
  if (!hasAttribution) {
    return <ModelOnlyBreakdown rows={meaningfulRows} open={open} setOpen={setOpen} />;
  }

  // Group rows by query_source for display
  const bySource = new Map<string, SourceRow[]>();
  for (const row of meaningfulRows) {
    const key = row.query_source || "unknown";
    const group = bySource.get(key) ?? [];
    group.push(row);
    bySource.set(key, group);
  }

  // Source order: main first, then subagent, auxiliary, unknown
  const SOURCE_ORDER = ["main", "subagent", "auxiliary", "unknown"];
  const sortedSources = Array.from(bySource.keys()).sort(
    (a, b) => (SOURCE_ORDER.indexOf(a) - SOURCE_ORDER.indexOf(b)) || a.localeCompare(b),
  );

  const grandTotal = data.rows.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
  const sourceTotal = (source: string) =>
    bySource.get(source)!.reduce((s, r) => s + (r.cost_usd ?? 0), 0);

  return (
    <div
      className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden"
      data-testid="cost-breakdown"
    >
      {/* Collapsible header — shows total + per-source summary when furled.
          Toggle is a prominent, colorful pill so it's obviously interactive. */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={`group w-full flex items-center gap-3 px-4 py-3 text-left transition-colors ${
          open ? "bg-indigo-500/10 hover:bg-indigo-500/15" : "hover:bg-indigo-500/5"
        }`}
      >
        {/* colorful toggle pill */}
        <span
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-indigo-400/40 bg-indigo-500/20 text-indigo-200 text-[10px] font-semibold group-hover:bg-indigo-500/30 group-hover:border-indigo-400/60 transition-colors flex-shrink-0"
          aria-hidden="true"
        >
          <span className={`transition-transform duration-150 ${open ? "rotate-90" : ""}`}>▶</span>
          {open ? "Hide" : "Details"}
        </span>
        <span className="text-[10px] text-zinc-400 uppercase tracking-widest">
          Cost by model
        </span>
        <span className="text-xs text-zinc-100 tabular-nums font-mono font-semibold">
          <LegacyCost>{fmtCost(grandTotal)}</LegacyCost>
        </span>
        {!open && (
          <span className="ml-auto hidden sm:flex items-center gap-3">
            {sortedSources.map((source) => (
              <span key={source} className="flex items-center gap-1.5">
                <SourceBadge source={source} />
                <span className="text-[10px] text-zinc-400 tabular-nums font-mono">
                  <LegacyCost>{fmtCost(sourceTotal(source))}</LegacyCost>
                </span>
              </span>
            ))}
          </span>
        )}
      </button>

      {open && (
      <>
      {/* Column headers */}
      <div className="hidden sm:grid grid-cols-[1fr_minmax(80px,auto)_minmax(80px,auto)_minmax(80px,auto)_minmax(60px,auto)] gap-0 px-4 py-2 border-t border-b border-zinc-800/60 text-[9px] text-zinc-600 uppercase tracking-widest">
        <span>Source / Model</span>
        <span className="text-right">Cost</span>
        <span className="text-right">Tokens in</span>
        <span className="text-right">Tokens out</span>
        <span className="text-right">Calls</span>
      </div>

      {/* Rows grouped by source */}
      {sortedSources.map((source) => {
        const rows = bySource.get(source)!;
        const sourceTotalCost = rows.reduce((s, r) => s + (r.cost_usd ?? 0), 0);

        return (
          <div key={source} className="border-b border-zinc-800/40 last:border-0">
            {/* Source header row */}
            <div className="grid grid-cols-[1fr_minmax(80px,auto)_minmax(80px,auto)_minmax(80px,auto)_minmax(60px,auto)] gap-0 px-4 py-2 bg-zinc-800/20">
              <div className="flex items-center gap-2">
                <SourceBadge source={source} />
                <span className="text-[10px] text-zinc-500 tabular-nums">
                  {rows.length} model{rows.length !== 1 ? "s" : ""}
                </span>
              </div>
              <span className="text-right text-xs text-zinc-300 tabular-nums font-mono">
                <LegacyCost>{fmtCost(sourceTotalCost)}</LegacyCost>
              </span>
              <span className="text-right text-xs text-zinc-600 tabular-nums">
                {fmtTokens(sumKnown(rows.map((r) => r.tokens_in)))}
              </span>
              <span className="text-right text-xs text-zinc-600 tabular-nums">
                {fmtTokens(sumKnown(rows.map((r) => r.tokens_out)))}
              </span>
              <span className="text-right text-xs text-zinc-600 tabular-nums">
                {fmtCount(sumKnown(rows.map((r) => r.calls)))}
              </span>
            </div>

            {/* Per-model detail rows */}
            {rows.map((row, i) => (
              <div
                key={`${source}-${row.model ?? "unknown"}-${i}`}
                className="grid grid-cols-[1fr_minmax(80px,auto)_minmax(80px,auto)_minmax(80px,auto)_minmax(60px,auto)] gap-0 px-4 py-2 pl-8 border-t border-zinc-800/30"
              >
                <span className="text-[10px] font-mono text-zinc-500 truncate">
                  {row.model ?? "unknown model"}
                </span>
                <span className="text-right text-[11px] text-zinc-400 tabular-nums font-mono">
                  <LegacyCost>{fmtCost(row.cost_usd)}</LegacyCost>
                </span>
                <span className="text-right text-[11px] text-zinc-500 tabular-nums">
                  {fmtTokens(row.tokens_in)}
                </span>
                <span className="text-right text-[11px] text-zinc-500 tabular-nums">
                  {fmtTokens(row.tokens_out)}
                </span>
                <span className="text-right text-[11px] text-zinc-500 tabular-nums">
                  {fmtCount(row.calls)}
                </span>
              </div>
            ))}
          </div>
        );
      })}
      </>
      )}
    </div>
  );
}
