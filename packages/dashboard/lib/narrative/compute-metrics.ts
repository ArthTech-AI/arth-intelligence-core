/**
 * Compute the 5-cell metrics object from spans.
 *
 * Cells: Duration | Agents | Tool calls | Failures | Cost tier
 *
 * - Duration: formatted traceDurationMs
 * - Agents: count of distinct non-null agentName values
 * - Tool calls: count of spans where getSpanCategory === 'tool' OR 'tool-err'
 * - Failures: tool-err category count + permission.denied name matches
 * - Cost tier: max of span.agentCostTier (DB column, NOT attributes['cost.tier'])
 *              ordering: low < medium < high
 */

import type { SpanRow } from "@/lib/traces-schema";
import { getSpanCategory } from "@/lib/span-colors";
import { formatDuration } from "./format-duration";

export interface SessionMetrics {
  duration: string;
  agentCount: number;
  toolCallCount: number;
  failureCount: number;
  costTier: string;  // "low" | "medium" | "high" | "—"
  /**
   * Actual cost in USD for this trace/segment.
   * Threaded from page-level fetch (getTraceCost), NOT derived from spans.
   * undefined = caller did not supply it (backwards-compat with pre-cost pages).
   * null = metric was fetched but no cost data was available yet.
   */
  costUsd?: number | null;
}

const TIER_ORDER: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

export function computeMetrics(spans: SpanRow[], traceDurationMs: number): SessionMetrics {
  const agentNames = new Set<string>();
  let toolCallCount = 0;
  let failureCount = 0;
  let maxTierValue = 0;
  let maxTierLabel = "—";

  for (const s of spans) {
    const attrs = s.attributes as Record<string, unknown> | null;
    const cat = getSpanCategory(s.name, attrs);

    if (s.agentName) agentNames.add(s.agentName);

    if (cat === "tool" || cat === "tool-err") toolCallCount++;
    if (cat === "tool-err") {
      failureCount++;
    } else if (s.name.includes("permission.denied")) {
      // Only count permission.denied separately when the span isn't already
      // counted as a tool-err (e.g. a span named "tool.bash.permission.denied"
      // would otherwise be counted twice).
      failureCount++;
    }

    // Cost tier from DB column (not attributes)
    if (s.agentCostTier) {
      const tierVal = TIER_ORDER[s.agentCostTier.toLowerCase()] ?? 0;
      if (tierVal > maxTierValue) {
        maxTierValue = tierVal;
        maxTierLabel = s.agentCostTier;
      }
    }
  }

  return {
    duration: formatDuration(traceDurationMs),
    agentCount: agentNames.size,
    toolCallCount,
    failureCount,
    costTier: maxTierLabel,
  };
}
