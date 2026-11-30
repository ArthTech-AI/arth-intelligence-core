import type { AgentNode, SessionInsight } from "@/lib/queries-agent-dag";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface NodeReportProps {
  node: AgentNode;
  /** Insights filtered to those mentioning this node's id or label */
  nodeInsights?: SessionInsight[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms === 0) return "instant";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatCost(usd: number | null): string {
  if (usd === null) return "—";
  return _formatCost(usd);
}

function formatNumber(n: number): string {
  return n.toLocaleString();
}

const SEVERITY_MINI: Record<SessionInsight["severity"], string> = {
  good:    "border-emerald-500/20 bg-emerald-500/5 text-emerald-300",
  watch:   "border-amber-500/20 bg-amber-500/5 text-amber-300",
  concern: "border-red-500/20 bg-red-500/5 text-red-300",
};

// ─── Sub-components ───────────────────────────────────────────────────────────

function ReportSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="text-[9px] font-semibold text-zinc-400 uppercase tracking-[0.18em]">{label}</div>
      {children}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function NodeReport({ node, nodeInsights = [] }: NodeReportProps) {
  const hasTokens =
    node.inputTokens !== null ||
    node.outputTokens !== null ||
    node.cacheReadTokens !== null ||
    node.cacheWriteTokens !== null;

  const totalToolCalls = node.toolBreakdown.reduce((s, t) => s + t.count, 0);
  const artifactCount =
    node.filesTouched.length +
    node.childAgents.length;

  return (
    <div className="space-y-4 pt-1">

      {/* ARTIFACTS */}
      <ReportSection label={`Artifacts produced (${node.filesTouched.length} files · ${node.childAgents.length} agents)`}>

        {node.filesTouched.length > 0 && (
          <details className="group/files">
            <summary className="cursor-pointer text-[11px] text-zinc-400 hover:text-zinc-200 list-none flex items-center gap-1 select-none">
              <span className="text-zinc-600 group-open/files:hidden">▶</span>
              <span className="text-zinc-600 hidden group-open/files:inline">▼</span>
              {node.filesTouched.length} file{node.filesTouched.length === 1 ? "" : "s"} modified
            </summary>
            <div className="mt-1.5 space-y-0.5 pl-3">
              {node.filesTouched.map((f) => (
                <div key={f} className="font-mono text-[10px] text-zinc-400 truncate">{f}</div>
              ))}
            </div>
          </details>
        )}

        {node.childAgents.length > 0 && (
          <details className="group/agents">
            <summary className="cursor-pointer text-[11px] text-zinc-400 hover:text-zinc-200 list-none flex items-center gap-1 select-none">
              <span className="text-zinc-600 group-open/agents:hidden">▶</span>
              <span className="text-zinc-600 hidden group-open/agents:inline">▼</span>
              {node.childAgents.length} subagent{node.childAgents.length === 1 ? "" : "s"} dispatched
            </summary>
            <div className="mt-1.5 space-y-1 pl-3">
              {node.childAgents.map((child, i) => (
                <div key={i} className="text-[11px] flex gap-2 items-baseline">
                  <span className="text-violet-400 flex-shrink-0">◈ {child.subagentType}</span>
                  {(child.prompt ?? child.description) && (
                    <span className="text-zinc-400 truncate italic">
                      &ldquo;{(child.prompt ?? child.description)?.slice(0, 60)}{(child.prompt ?? child.description ?? "").length > 60 ? "…" : ""}&rdquo;
                    </span>
                  )}
                  <span className="text-zinc-600 flex-shrink-0 ml-auto">
                    → {child.outcome ? child.outcome.slice(0, 40) + (child.outcome.length > 40 ? "…" : "") : "no output"}
                  </span>
                </div>
              ))}
            </div>
          </details>
        )}

        {artifactCount === 0 && (
          <p className="text-[11px] text-zinc-600 italic">No file or agent artifacts recorded.</p>
        )}
      </ReportSection>

      {/* EXECUTION DETAILS */}
      <ReportSection label="Execution details">
        <div className="space-y-1 text-[11px]">

          {totalToolCalls > 0 && (
            <details className="group/tools">
              <summary className="cursor-pointer text-zinc-400 hover:text-zinc-200 list-none flex items-center gap-1 select-none">
                <span className="text-zinc-600 group-open/tools:hidden">▶</span>
                <span className="text-zinc-600 hidden group-open/tools:inline">▼</span>
                Tools:{" "}
                <span className="text-zinc-300 font-mono ml-1">
                  {node.toolCounts.slice(0, 4).map((t) => `${t.n}× ${t.tool}`).join(" · ")}
                  {node.toolCounts.length > 4 ? " …" : ""}
                </span>
              </summary>
              <div className="mt-1.5 space-y-0.5 pl-3">
                {node.toolBreakdown.map((t) => (
                  <div key={t.tool} className="flex items-baseline justify-between gap-3">
                    <span className="text-zinc-300 font-mono">{t.tool}</span>
                    <span className="text-zinc-400 tabular-nums flex-shrink-0">
                      {t.count}× · {formatDuration(t.durationMs)}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}

          <div className="flex gap-4 flex-wrap text-zinc-400">
            <span>Duration: <span className="text-zinc-200 tabular-nums">{formatDuration(node.durationMs)}</span></span>
            <span>Cost: <span className="text-zinc-200 tabular-nums"><LegacyCost>{formatCost(node.costUsd)}</LegacyCost></span></span>
            <span>Spans: <span className="text-zinc-200 tabular-nums">{node.spanCount}</span></span>
          </div>

          {hasTokens && (
            <div className="flex gap-4 flex-wrap text-zinc-400">
              {node.inputTokens !== null && (
                <span>In: <span className="text-zinc-200 tabular-nums">{formatNumber(node.inputTokens)}</span></span>
              )}
              {node.outputTokens !== null && (
                <span>Out: <span className="text-zinc-200 tabular-nums">{formatNumber(node.outputTokens)}</span></span>
              )}
              {node.cacheReadTokens !== null && (
                <span>Cache↓: <span className="text-zinc-200 tabular-nums">{formatNumber(node.cacheReadTokens)}</span></span>
              )}
              {node.cacheWriteTokens !== null && (
                <span>Cache↑: <span className="text-zinc-200 tabular-nums">{formatNumber(node.cacheWriteTokens)}</span></span>
              )}
            </div>
          )}
        </div>
      </ReportSection>

      {/* ISSUES */}
      <ReportSection label="Issues in this work unit">
        {node.toolErrorCount > 0 ? (
          <p className="text-[11px] text-amber-300">
            ⚠ {node.toolErrorCount} tool failure{node.toolErrorCount === 1 ? "" : "s"}{node.status === "done" ? " recovered" : ""}
          </p>
        ) : node.status === "error" ? (
          <p className="text-[11px] text-red-400">✕ Work unit ended in a failed state.</p>
        ) : (
          <p className="text-[11px] text-zinc-600 italic">No issues recorded.</p>
        )}
      </ReportSection>

      {/* NODE-SPECIFIC INSIGHTS */}
      {nodeInsights.length > 0 && (
        <ReportSection label="Insights related to this node">
          <div className="space-y-1.5">
            {nodeInsights.map((ins) => (
              <div
                key={ins.id}
                className={`rounded border px-2.5 py-2 text-[11px] space-y-0.5 ${SEVERITY_MINI[ins.severity]}`}
              >
                <div className="font-medium">{ins.title}</div>
                <div className="text-zinc-400">{ins.description}</div>
                {ins.suggestion && (
                  <div className="text-zinc-300">
                    <span className="text-zinc-600">→ </span>{ins.suggestion}
                  </div>
                )}
              </div>
            ))}
          </div>
        </ReportSection>
      )}

    </div>
  );
}
