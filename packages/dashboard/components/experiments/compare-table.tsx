"use client";

import { formatCost as _formatCost } from "@/lib/format-currency";

// ─── CompareTable — T13 ───────────────────────────────────────────────────────
// Side-by-side 6-metric comparison table for two experiment labels.
// SC-5: renders cost, tokens, calls, cache_hit_rate, lines_edited, active_time
//       with no NaN/undefined — missing values render as "—".
// EC-3: date-range banner when sessions are non-overlapping.

export interface MetricBlock {
  cost_usd: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  calls: number | null;
  cache_hit_rate: number | null;
  lines_edited: number | null;
  active_time_ms: number | null;
}

interface CompareTableProps {
  leftLabel: string;
  rightLabel: string;
  left: MetricBlock;
  right: MetricBlock;
  /** EC-3: show warning when date ranges don't overlap */
  nonOverlapping?: boolean;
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

function fmtPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1_000) return `${ms.toFixed(0)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1_000);
  return `${m}m ${s}s`;
}

// ─── Delta indicator ─────────────────────────────────────────────────────────

type Direction = "lower-better" | "higher-better";

function delta(
  leftVal: number | null,
  rightVal: number | null,
  direction: Direction,
): { pct: number; better: boolean } | null {
  if (leftVal === null || rightVal === null) return null;
  if (!Number.isFinite(leftVal) || !Number.isFinite(rightVal)) return null;
  if (leftVal === 0) return null;
  const pct = ((rightVal - leftVal) / Math.abs(leftVal)) * 100;
  const better = direction === "lower-better" ? pct < 0 : pct > 0;
  return { pct, better };
}

function DeltaBadge({ d }: { d: { pct: number; better: boolean } | null }) {
  if (!d) return null;
  const sign = d.pct > 0 ? "+" : "";
  return (
    <span
      className={`inline-block text-[10px] tabular-nums px-1 rounded-sm ${
        d.better ? "text-emerald-400 bg-emerald-500/10" : "text-red-400 bg-red-500/10"
      }`}
      title={`${sign}${d.pct.toFixed(1)}% vs left`}
    >
      {sign}{d.pct.toFixed(1)}%
    </span>
  );
}

// ─── Row definition ───────────────────────────────────────────────────────────

interface RowDef {
  label: string;
  leftFmt: string;
  rightFmt: string;
  d: { pct: number; better: boolean } | null;
  testId: string;
}

function buildRows(left: MetricBlock, right: MetricBlock): RowDef[] {
  const tokenLeft = (left.tokens_in ?? 0) + (left.tokens_out ?? 0) || null;
  const tokenRight = (right.tokens_in ?? 0) + (right.tokens_out ?? 0) || null;
  const tokenLeftRaw = left.tokens_in !== null || left.tokens_out !== null ? tokenLeft : null;
  const tokenRightRaw = right.tokens_in !== null || right.tokens_out !== null ? tokenRight : null;

  return [
    {
      label: "Cost",
      leftFmt: fmtCost(left.cost_usd),
      rightFmt: fmtCost(right.cost_usd),
      d: delta(left.cost_usd, right.cost_usd, "lower-better"),
      testId: "metric-cost",
    },
    {
      label: "Tokens (in + out)",
      leftFmt: fmtTokens(tokenLeftRaw),
      rightFmt: fmtTokens(tokenRightRaw),
      d: delta(tokenLeftRaw, tokenRightRaw, "lower-better"),
      testId: "metric-tokens",
    },
    {
      label: "API Calls",
      leftFmt: fmtCount(left.calls),
      rightFmt: fmtCount(right.calls),
      d: delta(left.calls, right.calls, "lower-better"),
      testId: "metric-calls",
    },
    {
      label: "Cache Hit Rate",
      leftFmt: fmtPct(left.cache_hit_rate),
      rightFmt: fmtPct(right.cache_hit_rate),
      d: delta(left.cache_hit_rate, right.cache_hit_rate, "higher-better"),
      testId: "metric-cache-hit-rate",
    },
    {
      label: "Lines Edited",
      leftFmt: fmtCount(left.lines_edited),
      rightFmt: fmtCount(right.lines_edited),
      d: delta(left.lines_edited, right.lines_edited, "higher-better"),
      testId: "metric-lines-edited",
    },
    {
      label: "Active Time",
      leftFmt: fmtDuration(left.active_time_ms),
      rightFmt: fmtDuration(right.active_time_ms),
      d: delta(left.active_time_ms, right.active_time_ms, "lower-better"),
      testId: "metric-active-time",
    },
  ];
}

// ─── Component ────────────────────────────────────────────────────────────────

export function CompareTable({
  leftLabel,
  rightLabel,
  left,
  right,
  nonOverlapping = false,
}: CompareTableProps) {
  const rows = buildRows(left, right);

  return (
    <div className="space-y-3" data-testid="compare-table">
      {/* EC-3 non-overlapping date-range banner */}
      {nonOverlapping && (
        <div
          role="note"
          className="flex items-start gap-2 px-3 py-2 bg-amber-500/5 border border-amber-500/20 rounded-sm text-xs text-amber-400"
          data-testid="non-overlapping-banner"
        >
          <span className="flex-shrink-0 mt-0.5" aria-hidden="true">⚠</span>
          <span>
            Sessions are non-overlapping — comparison may reflect different project states.
          </span>
        </div>
      )}

      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        {/* Header row */}
        <div className="grid grid-cols-[1fr_minmax(100px,1fr)_minmax(100px,1fr)] gap-0">
          <div className="px-4 py-2 border-b border-zinc-800 text-[9px] text-zinc-500 uppercase tracking-widest">
            Metric
          </div>
          <div className="px-4 py-2 border-b border-l border-zinc-800 text-[9px] text-zinc-500 uppercase tracking-widest font-mono truncate">
            {leftLabel}
          </div>
          <div className="px-4 py-2 border-b border-l border-zinc-800 text-[9px] text-zinc-500 uppercase tracking-widest font-mono truncate">
            {rightLabel}
          </div>
        </div>

        {/* Metric rows */}
        {rows.map((row, i) => {
          // Emphasize the winning side so the better label is scannable at a
          // glance; ties (<1% delta) and missing values stay neutral.
          const decisive = row.d !== null && Math.abs(row.d.pct) >= 1;
          const leftWins = decisive && !row.d!.better;
          const rightWins = decisive && row.d!.better;
          return (
            <div
              key={row.testId}
              className={`grid grid-cols-[1fr_minmax(100px,1fr)_minmax(100px,1fr)] gap-0 ${
                i < rows.length - 1 ? "border-b border-zinc-800/60" : ""
              }`}
              data-testid={row.testId}
            >
              {/* Label cell */}
              <div className="px-4 py-3 flex items-center">
                <span className="text-xs text-zinc-500">{row.label}</span>
              </div>

              {/* Left value */}
              <div className={`px-4 py-3 border-l border-zinc-800/60 flex items-center ${leftWins ? "bg-emerald-500/5" : ""}`}>
                <span className={`text-xs tabular-nums font-mono ${leftWins ? "text-emerald-300 font-semibold" : "text-zinc-200"}`}>
                  {row.leftFmt}
                </span>
              </div>

              {/* Right value + delta */}
              <div className={`px-4 py-3 border-l border-zinc-800/60 flex items-center gap-2 ${rightWins ? "bg-emerald-500/5" : ""}`}>
                <span className={`text-xs tabular-nums font-mono ${rightWins ? "text-emerald-300 font-semibold" : "text-zinc-200"}`}>
                  {row.rightFmt}
                </span>
                <DeltaBadge d={row.d} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
