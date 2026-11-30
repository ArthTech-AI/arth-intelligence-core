import type { SessionInsight } from "@/lib/queries-agent-dag";
import { LegacyIfCost } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface InsightsStripProps {
  insights: SessionInsight[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const SEVERITY_DOT: Record<SessionInsight["severity"], string> = {
  good:    "bg-emerald-400",
  watch:   "bg-amber-400",
  concern: "bg-red-400",
};

const SEVERITY_SUMMARY: Record<SessionInsight["severity"], string> = {
  good:    "text-emerald-400",
  watch:   "text-amber-400",
  concern: "text-red-400",
};

// ─── Component ────────────────────────────────────────────────────────────────

// insights prop is passed directly from dag.insights — re-renders are automatic
// when the parent session page re-fetches the DAG (no local state needed here).
export function InsightsStrip({ insights }: InsightsStripProps) {
  if (insights.length === 0) return null;

  const visible = insights.slice(0, 6);

  return (
    <div>
      <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-zinc-400 mb-1.5">
        Insights
      </p>
      <div className="flex flex-col divide-y divide-zinc-800/60">
        {visible.map((insight) => (
          <details key={insight.id} className="group">
            <summary className="flex items-center gap-2 py-1.5 cursor-pointer list-none select-none">
              <span
                className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${SEVERITY_DOT[insight.severity]}`}
                aria-hidden="true"
              />
              <span className="text-[12px] font-medium text-zinc-200 truncate flex-1 leading-none">
                <LegacyIfCost>{insight.title}</LegacyIfCost>
              </span>
              {insight.metric && (
                <span className="text-[11px] tabular-nums text-zinc-400 flex-shrink-0">
                  <LegacyIfCost>{insight.metric}</LegacyIfCost>
                </span>
              )}
              <span
                className="text-[10px] text-zinc-600 group-open:rotate-90 transition-transform duration-150 flex-shrink-0"
                aria-hidden="true"
              >
                ›
              </span>
            </summary>
            <div className="pl-4 pb-2 space-y-1">
              <p className="text-[11px] text-zinc-400 leading-relaxed">
                <LegacyIfCost>{insight.description}</LegacyIfCost>
              </p>
              {insight.suggestion && (
                <p className={`text-[11px] leading-relaxed flex gap-1.5 ${SEVERITY_SUMMARY[insight.severity]}`}>
                  <span aria-hidden="true">→</span>
                  <span className="text-zinc-300"><LegacyIfCost>{insight.suggestion}</LegacyIfCost></span>
                </p>
              )}
            </div>
          </details>
        ))}
      </div>
    </div>
  );
}
