import type { AgentNode, SessionInsight, Phase } from "./types";

const INSIGHT_CAP = 6;
const SEVERITY_ORDER: Record<SessionInsight["severity"], number> = { concern: 0, watch: 1, good: 2 };

function fmtCost(usd: number | null): string {
  if (usd === null) return "—";
  return `$${usd.toFixed(2)}`;
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

function fmtPct(n: number): string {
  return `${Math.round(n)}%`;
}

function computeInsights(
  nodes: AgentNode[],
  totalCostUsd: number | null,
  totalDurationMs: number,
): SessionInsight[] {
  const raw: SessionInsight[] = [];

  const totalToolCalls = nodes.reduce((s, n) => s + n.spanCount, 0);
  const totalToolErrors = nodes.reduce((s, n) => s + n.toolErrorCount, 0);

  // 1. Cost concentration — single node ≥50% of total
  if (totalCostUsd != null && totalCostUsd > 0) {
    for (const node of nodes) {
      if (node.costUsd != null && node.costUsd / totalCostUsd >= 0.5) {
        const pct = Math.round((node.costUsd / totalCostUsd) * 100);
        raw.push({
          id: `cost-concentration-${node.id}`,
          severity: "watch",
          title: `${node.label} dominates session cost`,
          description: `${node.label} was ${fmtPct(pct)} of total spend (${fmtCost(node.costUsd)}). Most other work units ran much cheaper.`,
          suggestion: "Inspect this work unit's tool breakdown — high Bash or Read counts often indicate retries.",
          metric: fmtCost(node.costUsd),
        });
        break; // at most one cost concentration per session
      }
    }
  }

  // 2. Tool error rate — total errors ≥10
  if (totalToolErrors >= 10 && totalToolCalls > 0) {
    const rate = (totalToolErrors / totalToolCalls) * 100;
    const topNode = [...nodes].sort((a, b) => b.toolErrorCount - a.toolErrorCount)[0];
    raw.push({
      id: "tool-error-rate",
      severity: rate > 5 ? "concern" : "watch",
      title: "High tool failure rate",
      description: `${totalToolErrors} of ${totalToolCalls} tool calls failed (${fmtPct(rate)}%). Most failures were in ${topNode?.label ?? "unknown"}.`,
      suggestion: "Check whether failed Bash commands had recoverable errors — fixing these reduces retries and cost.",
      metric: `${totalToolErrors} errors`,
    });
  }

  // 3. Retry detection — top tool count > 30 in Bash/Read/Edit
  const RETRY_TOOLS = new Set(["Bash", "Read", "Edit"]);
  for (const node of nodes) {
    const top = node.toolBreakdown[0];
    if (top && top.count > 30 && RETRY_TOOLS.has(top.tool)) {
      raw.push({
        id: `retry-${node.id}`,
        severity: "watch",
        title: `${node.label} called ${top.tool} ${top.count}× — possible retry loop`,
        description: `Heavy repetition of one tool often indicates the model retrying a failing operation.`,
        suggestion: "Review the spans for that work unit; consider better error feedback or breaking the task into smaller steps.",
        metric: `${top.count}× ${top.tool}`,
      });
    }
  }

  // 4. Phase imbalance — any phase with ≥80% of total duration
  if (totalDurationMs > 0) {
    const PHASES: Phase[] = ["discover", "plan", "build", "test", "review", "other"];
    for (const phase of PHASES) {
      const phaseDuration = nodes
        .filter((n) => n.phase === phase)
        .reduce((s, n) => s + n.durationMs, 0);
      if (phaseDuration / totalDurationMs >= 0.8) {
        // A10 — node durationMs values can overlap (concurrent spans are summed
        // rather than merged into a non-overlapping interval union), so the raw
        // ratio can exceed 1.0 and produce insights like "254% of session time".
        // Clamp at 100% here; a proper interval-union merge would require
        // start/end timestamps on AgentNode, which aren't available at this layer.
        const pct = Math.min(100, Math.round((phaseDuration / totalDurationMs) * 100));
        const phaseLabel = phase.charAt(0).toUpperCase() + phase.slice(1);
        raw.push({
          id: `phase-imbalance-${phase}`,
          severity: "watch",
          title: `${phaseLabel} phase took ${fmtPct(pct)} of session time`,
          description: `Most of the wall clock was spent in one phase. Sessions usually distribute more evenly.`,
          suggestion: "Check whether earlier phases (e.g., Plan) were skipped — front-loading planning often shortens build time.",
          metric: fmtDuration(phaseDuration),
        });
        break;
      }
    }
  }

  // 5. Errored work unit
  for (const node of nodes) {
    if (node.status === "error") {
      raw.push({
        id: `errored-node-${node.id}`,
        severity: "concern",
        title: `${node.label} ended in error`,
        description: `${node.label} did not complete successfully. ${node.toolErrorCount} tool error${node.toolErrorCount !== 1 ? "s" : ""} before failure.`,
        suggestion: "Open the work unit's pane and review its outcome line + Spans tab for the failing operation.",
      });
    }
  }

  // 6. Subagent dispatch
  for (const node of nodes) {
    if (node.childAgents.length > 0) {
      const n = node.childAgents.length;
      raw.push({
        id: `subagent-dispatch-${node.id}`,
        severity: "good",
        title: `${node.label} delegated to ${n} subagent${n !== 1 ? "s" : ""}`,
        description: "Sub-agent dispatch keeps the orchestrator's context window clean and lets specialized models handle their own scope.",
        suggestion: null,
        metric: `${n} agent${n !== 1 ? "s" : ""}`,
      });
    }
  }

  // 7. Clean run — no concerns, no errors, no tool errors
  const hasConcernOrWatch = raw.some((r) => r.severity === "concern" || r.severity === "watch");
  const hasErrors = nodes.some((n) => n.status === "error");
  if (!hasConcernOrWatch && !hasErrors && totalToolErrors === 0) {
    raw.push({
      id: "clean-run",
      severity: "good",
      title: "Clean execution",
      description: "All work units completed without tool failures or errored phases.",
      suggestion: null,
    });
  }

  // TODO: Rule 8 — cost vs project baseline: compare totalCostUsd to avg cost from
  // agent_scores or trace history for this session's dominant skill. Needs a DB query
  // against traces grouped by skill_name — defer until agent_scores accumulate data.

  // Dedup by id — if the same insight fires more than once (e.g. a retry-loop
  // insight at different span counts across incremental SSE updates), keep the
  // last occurrence which has the highest/latest count.
  const deduped = new Map<string, SessionInsight>();
  for (const ins of raw) deduped.set(ins.id, ins);
  const unique = [...deduped.values()];

  // Sort: concern → watch → good, stable within severity (insertion order preserved)
  unique.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  return unique.slice(0, INSIGHT_CAP);
}

export { computeInsights };
