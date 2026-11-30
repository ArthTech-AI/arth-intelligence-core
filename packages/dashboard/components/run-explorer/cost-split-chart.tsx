"use client";

import { useId } from "react";
import type { CostValue, TurnRow } from "@arth/engine";
import { CostValueText, LOCAL_ZERO, describeCost, formatUsd } from "./cost-value";

// ─── CostSplitChart (Run Explorer F3, owner override: keep) ───────────────────
// Two stacked bars: cost split per turn, and cost split per model for the whole
// session. Colour is never the only channel: every series has its own fill
// PATTERN (solid / diagonal / dots / cross-hatch), the legend repeats the
// pattern, and every number is also in an adjacent table. Each SVG is
// role="img" with a full aria-label.
//
// Missing data is never drawn as 0: an n/a or unknown component is left out of
// the stack and flagged with a dashed "n/a" stub plus a note; the tables show
// the real CostValue text. Only usd (and local0, a genuine $0) contribute length.

type SplitKey = keyof TurnRow["costSplit"];

interface Series {
  key: SplitKey;
  label: string;
  color: string;
  ink: string;
  pattern: "solid" | "diag" | "dots" | "cross";
}

const SERIES: Series[] = [
  { key: "uncached", label: "Uncached input", color: "#38bdf8", ink: "#082f49", pattern: "solid" },
  { key: "cacheRead", label: "Cache read", color: "#34d399", ink: "#022c22", pattern: "diag" },
  { key: "cacheWrite", label: "Cache write", color: "#fbbf24", ink: "#451a03", pattern: "dots" },
  { key: "output", label: "Output", color: "#a78bfa", ink: "#2e1065", pattern: "cross" },
];

const MAX_TURN_BARS = 60;

/** usd contributes its value, local0 is a real zero; everything else is "no number". */
function amount(c: CostValue): number | null {
  if (c.kind === "usd") return c.usd;
  if (c.kind === "local0") return 0;
  return null;
}

function Patterns({ prefix }: { prefix: string }) {
  return (
    <defs>
      {SERIES.map((s) => (
        <pattern key={s.key} id={`${prefix}-${s.key}`} width="6" height="6" patternUnits="userSpaceOnUse">
          <rect width="6" height="6" fill={s.color} />
          {s.pattern === "diag" && <path d="M-1,1 l2,-2 M0,6 l6,-6 M5,7 l2,-2" stroke={s.ink} strokeWidth="1.2" />}
          {s.pattern === "dots" && <circle cx="3" cy="3" r="1.2" fill={s.ink} />}
          {s.pattern === "cross" && (
            <path d="M0,0 l6,6 M6,0 l-6,6" stroke={s.ink} strokeWidth="1" />
          )}
        </pattern>
      ))}
    </defs>
  );
}

function Legend({ prefix }: { prefix: string }) {
  return (
    <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[11px] text-zinc-300" data-testid="split-legend">
      {SERIES.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <svg width="14" height="14" aria-hidden="true">
            <Patterns prefix={`${prefix}-lg`} />
            <rect width="14" height="14" fill={`url(#${prefix}-lg-${s.key})`} stroke="#a1a1aa" strokeWidth="0.5" />
          </svg>
          {s.label} <span className="text-zinc-400">({s.pattern})</span>
        </li>
      ))}
      <li className="flex items-center gap-1.5">
        <svg width="14" height="14" aria-hidden="true">
          <rect x="0.5" y="3.5" width="13" height="7" fill="none" stroke="#a1a1aa" strokeDasharray="2 2" />
        </svg>
        n/a (not priced; not drawn as 0)
      </li>
    </ul>
  );
}

// ─── Aggregation (also used by the tables) ────────────────────────────────────

export interface SplitAgg {
  /** Sum of the components that have a number. */
  usd: Record<SplitKey, number>;
  /** Turns whose component had no number (n/a or unknown). */
  naTurns: Record<SplitKey, number>;
  /** Turns whose component had a number (usd or local0). */
  knownTurns: Record<SplitKey, number>;
  /** Of those, turns priced as usd (a local0 component is a genuine $0, not a computed amount). */
  usdTurns: Record<SplitKey, number>;
}

function emptyAgg(): SplitAgg {
  return {
    usd: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    naTurns: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    knownTurns: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    usdTurns: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  };
}

export function aggregate(turns: TurnRow[]): SplitAgg {
  const agg = emptyAgg();
  for (const t of turns) {
    for (const s of SERIES) {
      const v = amount(t.costSplit[s.key]);
      if (v === null) agg.naTurns[s.key] += 1;
      else {
        agg.usd[s.key] += v;
        agg.knownTurns[s.key] += 1;
        if (t.costSplit[s.key].kind === "usd") agg.usdTurns[s.key] += 1;
      }
    }
  }
  return agg;
}

const sumKnown = (u: Record<SplitKey, number>): number => u.uncached + u.cacheRead + u.cacheWrite + u.output;
const anyNa = (n: Record<SplitKey, number>): boolean => n.uncached + n.cacheRead + n.cacheWrite + n.output > 0;

function aggCell(agg: SplitAgg, key: SplitKey): string {
  const n = agg.naTurns[key];
  const label = `${n} ${n === 1 ? "turn" : "turns"}`;
  // Nothing priced at all: say n/a, never a fabricated "<$0.0001".
  if (agg.knownTurns[key] === 0 && n > 0) return `n/a in ${label}`;
  // Only local0 contributed (a registered local model): a real $0, same text as CostValueText.
  const base = agg.usdTurns[key] === 0 ? LOCAL_ZERO : formatUsd(agg.usd[key]);
  return n > 0 ? `${base} + n/a in ${label}` : base;
}

// ─── Per-turn stacked bars ────────────────────────────────────────────────────

const CHART_H = 140;
const PAD_T = 14;
const BAR_W = 10;
const BAR_GAP = 4;
const PAD_L = 6;
/** The scale stays linear (honest), but any priced value above 0 gets at least this many px. */
export const MIN_SEGMENT_PX = 2;

function turnTotal(t: TurnRow): number {
  // Only components that have a number contribute length; unpriced ones are skipped, not zeroed.
  let sum = 0;
  for (const x of SERIES) {
    const v = amount(t.costSplit[x.key]);
    if (v !== null) sum += v;
  }
  return sum;
}

function TurnBars({ turns, prefix }: { turns: TurnRow[]; prefix: string }) {
  const totals = turns.map(turnTotal);
  const max = Math.max(1e-12, ...totals);
  const innerH = CHART_H - PAD_T - 6;
  const width = PAD_L * 2 + turns.length * (BAR_W + BAR_GAP);
  const naTurns = turns.filter((t) => SERIES.some((s) => amount(t.costSplit[s.key]) === null)).length;
  const topIdx = totals.indexOf(Math.max(...totals));
  const top = turns[topIdx];
  // Short summary; the full numbers live in the table that follows the chart.
  const label =
    `Stacked list-price cost per turn, last ${turns.length} turns; ` +
    `${top && totals[topIdx]! > 0 ? `highest ${formatUsd(totals[topIdx]!)} at turn #${top.index}` : "no priced cost above $0"}; ` +
    `n/a in ${naTurns} ${naTurns === 1 ? "turn" : "turns"}; full values in the table below`;
  return (
    <div className="overflow-x-auto">
      <svg
        role="img"
        aria-label={label}
        width={width}
        height={CHART_H}
        viewBox={`0 0 ${width} ${CHART_H}`}
        data-testid="chart-per-turn"
        className="text-zinc-400"
      >
        <Patterns prefix={prefix} />
        {turns.map((t, i) => {
          const x = PAD_L + i * (BAR_W + BAR_GAP);
          let y = CHART_H - 6;
          let hasNa = false;
          const values = SERIES.map((s) => `${s.label.toLowerCase()} ${describeCost(t.costSplit[s.key]).text}`).join(", ");
          return (
            <g key={t.index} data-turn={t.index} data-explorer-cost="true">
              <title>{`Turn #${t.index}: ${values}`}</title>
              {SERIES.map((s) => {
                const v = amount(t.costSplit[s.key]);
                if (v === null) {
                  hasNa = true;
                  return null;
                }
                const h = v > 0 ? Math.max((v / max) * innerH, MIN_SEGMENT_PX) : 0;
                y -= h;
                return (
                  <rect
                    key={s.key}
                    x={x}
                    y={y}
                    width={BAR_W}
                    height={h}
                    fill={`url(#${prefix}-${s.key})`}
                    data-series={s.key}
                    data-usd={v}
                  />
                );
              })}
              {hasNa && (
                <rect
                  x={x}
                  y={y - 8}
                  width={BAR_W}
                  height={7}
                  fill="none"
                  stroke="currentColor"
                  strokeDasharray="2 2"
                  data-na="true"
                />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ─── Session-by-model bars ────────────────────────────────────────────────────

function modelTotalText(agg: SplitAgg): string {
  const known = SERIES.reduce((n, s) => n + agg.knownTurns[s.key], 0);
  const usdTurns = SERIES.reduce((n, s) => n + agg.usdTurns[s.key], 0);
  if (known === 0) return "n/a";
  const base = usdTurns === 0 ? LOCAL_ZERO : formatUsd(sumKnown(agg.usd));
  return anyNa(agg.naTurns) ? `${base} + n/a` : base;
}

function ModelBars({ byModel, prefix }: { byModel: { model: string; agg: SplitAgg }[]; prefix: string }) {
  const rowH = 22;
  const labelW = 180;
  const barMax = 360;
  const valueW = 170;
  const max = Math.max(1e-12, ...byModel.map((m) => sumKnown(m.agg.usd)));
  const height = byModel.length * rowH + 6;
  const label = [
    `Stacked bar chart of list-price cost by model, ${byModel.length} models.`,
    ...byModel.map((m) => {
      const parts = SERIES.map((s) => `${s.label.toLowerCase()} ${aggCell(m.agg, s.key)}`);
      return `${m.model}: ${parts.join(", ")}.`;
    }),
  ].join(" ");
  return (
    <div className="overflow-x-auto">
      <svg
        role="img"
        aria-label={label}
        width={labelW + barMax + valueW}
        height={height}
        viewBox={`0 0 ${labelW + barMax + valueW} ${height}`}
        data-testid="chart-by-model"
        className="text-zinc-300"
      >
        <Patterns prefix={prefix} />
        {byModel.map((m, i) => {
          const y = 3 + i * rowH;
          let x = labelW;
          return (
            <g key={m.model} data-model={m.model} data-explorer-cost="true">
              <text x={labelW - 6} y={y + 12} textAnchor="end" fontSize="11" fill="currentColor">
                {m.model.length > 26 ? `${m.model.slice(0, 25)}…` : m.model}
              </text>
              {SERIES.map((s) => {
                if (m.agg.knownTurns[s.key] === 0) return null; // nothing priced: no bar
                const v = m.agg.usd[s.key];
                const w = v > 0 ? Math.max((v / max) * barMax, MIN_SEGMENT_PX) : 0;
                const rect = (
                  <rect
                    key={s.key}
                    x={x}
                    y={y}
                    width={w}
                    height={16}
                    fill={`url(#${prefix}-${s.key})`}
                    data-series={s.key}
                    data-usd={v}
                  />
                );
                x += w;
                return rect;
              })}
              {anyNa(m.agg.naTurns) && (
                <rect
                  x={x + 2}
                  y={y + 1}
                  width={22}
                  height={14}
                  fill="none"
                  stroke="currentColor"
                  strokeDasharray="2 2"
                  data-na="true"
                />
              )}
              <text
                x={x + (anyNa(m.agg.naTurns) ? 30 : 6)}
                y={y + 12}
                fontSize="11"
                fill="currentColor"
                data-testid={`model-total-${m.model}`}
              >
                {modelTotalText(m.agg)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ─── Chart + table equivalents ────────────────────────────────────────────────

export function CostSplitChart({ turns, allTurns }: { turns: TurnRow[]; allTurns: TurnRow[] }) {
  const prefix = useId().replace(/:/g, "");
  const shown = turns.length > MAX_TURN_BARS ? turns.slice(-MAX_TURN_BARS) : turns;

  const models = [...new Set(allTurns.map((t) => t.model))];
  const byModel = models
    .map((model) => ({ model, agg: aggregate(allTurns.filter((t) => t.model === model)) }))
    .sort((a, b) => sumKnown(b.agg.usd) - sumKnown(a.agg.usd));

  const naTurnCount = shown.filter((t) => SERIES.some((s) => amount(t.costSplit[s.key]) === null)).length;

  if (turns.length === 0) return null;

  return (
    <section aria-labelledby={`${prefix}-h`} className="space-y-3" data-testid="cost-split-chart">
      <h3 id={`${prefix}-h`} className="text-[10px] font-semibold uppercase tracking-widest text-zinc-400">
        Cost split (list-price estimate, not billed)
      </h3>
      <Legend prefix={prefix} />

      <div className="space-y-1">
        <p className="text-[11px] text-zinc-300">
          Per turn{turns.length > shown.length ? `: last ${shown.length} of ${turns.length} turns` : ""}
        </p>
        <TurnBars turns={shown} prefix={`${prefix}-t`} />
        <details className="text-[11px] text-zinc-300">
          <summary className="cursor-pointer text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400">
            Table view: cost per turn
          </summary>
          <div className="max-h-64 overflow-auto">
            <table className="mt-1 w-full text-left" data-testid="table-per-turn">
              <caption className="sr-only">Cost split per turn</caption>
              <thead>
                <tr className="text-zinc-400">
                  <th scope="col" className="py-0.5 pr-3 font-medium">
                    Turn
                  </th>
                  {SERIES.map((s) => (
                    <th key={s.key} scope="col" className="py-0.5 pr-3 text-right font-medium">
                      {s.label}
                    </th>
                  ))}
                  <th scope="col" className="py-0.5 text-right font-medium">
                    Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((t) => (
                  <tr key={t.index} data-turn={t.index}>
                    <th scope="row" className="py-0.5 pr-3 font-normal text-zinc-300">
                      #{t.index}
                    </th>
                    {SERIES.map((s) => {
                      const v = amount(t.costSplit[s.key]);
                      return (
                        <td
                          key={s.key}
                          className="pr-3 text-right"
                          data-series={s.key}
                          data-usd={v === null ? "" : v}
                        >
                          <CostValueText cost={t.costSplit[s.key]} />
                        </td>
                      );
                    })}
                    <td className="text-right">
                      <CostValueText cost={t.cost} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
        {naTurnCount > 0 && (
          <p className="text-[11px] text-zinc-400" data-testid="chart-na-note">
            {naTurnCount} {naTurnCount === 1 ? "turn has" : "turns have"} components that are not priced (n/a or price
            unknown). They are left out of the bars and marked with a dashed stub, never drawn as zero.
          </p>
        )}
      </div>

      <div className="space-y-1">
        <p className="text-[11px] text-zinc-300">Session by model</p>
        <ModelBars byModel={byModel} prefix={`${prefix}-m`} />
        <table className="w-full text-left text-[11px]" data-testid="table-by-model">
          <caption className="sr-only">Cost split by model</caption>
          <thead>
            <tr className="text-zinc-400">
              <th scope="col" className="py-0.5 pr-3 font-medium">
                Model
              </th>
              {SERIES.map((s) => (
                <th key={s.key} scope="col" className="py-0.5 pr-3 text-right font-medium">
                  {s.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {byModel.map((m) => (
              <tr key={m.model} data-model={m.model}>
                <th scope="row" className="py-0.5 pr-3 font-normal text-zinc-300">
                  {m.model}
                </th>
                {SERIES.map((s) => (
                  <td
                    key={s.key}
                    className="pr-3 text-right tabular-nums text-zinc-200"
                    data-explorer-cost="true"
                    data-series={s.key}
                    data-usd={m.agg.knownTurns[s.key] === 0 ? "" : m.agg.usd[s.key]}
                  >
                    {aggCell(m.agg, s.key)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
