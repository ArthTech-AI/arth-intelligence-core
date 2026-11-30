"use client";

/**
 * MetricsRow — 6-cell horizontal metrics strip.
 * Cells: Duration | Agents | Tool calls | Failures | Cost tier | Cost
 *
 * "Cost tier" (cell 5) is heuristic — always present from agentCostTier.
 * "Cost" (cell 6) is ground truth — populated from getTraceCost(), shows "—"
 * when no OTLP metrics have been correlated for this trace.
 *
 * The two cells are intentionally separate: tier is always available,
 * cost-in-dollars is only available when OTEL_METRICS_EXPORTER=otlp is set.
 */

import type { ReactNode } from "react";
import type { SessionMetrics } from "@/lib/narrative/compute-metrics";
import { formatCost } from "@/lib/narrative/format-cost";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

interface MetricsCellProps {
  label: string;
  value: string | number | ReactNode;
  accent?: string;
  title?: string;
}

function MetricsCell({ label, value, accent, title }: MetricsCellProps) {
  return (
    <div
      className="flex flex-col items-start gap-0.5 min-w-0"
      title={title}
      data-testid={`metrics-cell-${label.toLowerCase().replace(/\s+/g, "-")}`}
    >
      <span className="text-[9px] text-zinc-600 uppercase tracking-wider leading-none">
        {label}
      </span>
      <span className={`num text-sm font-medium ${accent ?? "text-zinc-200"}`}>
        {value}
      </span>
    </div>
  );
}

interface MetricsRowProps {
  metrics: SessionMetrics;
  /** Actual cost in USD threaded from page-level getTraceCost() fetch.
   *  undefined (default) = caller didn't pass it; renders "—" for backwards compat.
   *  null = fetched but no correlated metrics exist; renders "—".
   *  number = renders formatted dollar value (including "$0.00" for zero). */
  costUsd?: number | null;
}

export function MetricsRow({ metrics, costUsd }: MetricsRowProps) {
  return (
    <div
      className="flex items-start gap-6 flex-wrap"
      data-testid="metrics-row"
    >
      <MetricsCell
        label="Duration"
        value={metrics.duration}
        accent="text-indigo-400"
        title="Total session duration"
      />
      <MetricsCell
        label="Agents"
        value={metrics.agentCount}
        accent="text-violet-400"
        title="Number of distinct agents active in this session"
      />
      <MetricsCell
        label="Tool calls"
        value={metrics.toolCallCount}
        accent="text-emerald-400"
        title="Total tool-call spans (including failures)"
      />
      <MetricsCell
        label="Failures"
        value={metrics.failureCount}
        accent={metrics.failureCount > 0 ? "text-rose-400" : "text-zinc-500"}
        title="Tool errors and permission denials"
      />
      <MetricsCell
        label="Cost tier"
        value={metrics.costTier}
        accent={
          metrics.costTier === "high"
            ? "text-amber-400"
            : metrics.costTier === "medium"
              ? "text-yellow-400"
              : metrics.costTier === "low"
                ? "text-emerald-400"
                : "text-zinc-500"
        }
        title="Highest agent cost tier observed (low / medium / high)"
      />
      <MetricsCell
        label="Cost"
        value={<LegacyCost>{formatCost(costUsd)}</LegacyCost>}
        accent={costUsd != null ? "text-amber-400" : "text-zinc-500"}
        title={
          costUsd != null
            ? "Actual cost from OTLP metrics (claude_code.cost.usage)"
            : "Cost not available — set OTEL_METRICS_EXPORTER=otlp to enable"
        }
      />
    </div>
  );
}
