"use client";

import type { SessionSnapshot, SessionPhase, ToolkitAction } from "@/lib/queries";
import { useState } from "react";
import { LiveTimer } from "@/components/shared/live-timer";
import { getToolConfig as getToolCfg } from "@/lib/tool-config";

// ── Tool color adapter ──────────────────────────────────────────────────────

function getToolLabel(tool: string) {
  return getToolCfg(tool).label;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

export function formatElapsed(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m < 60) return `${m}m${s.toString().padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${(m % 60).toString().padStart(2, "0")}m`;
}

export function formatCost(cost: number | null): string {
  if (cost === null) return "Unknown";
  if (cost < 0.01) return "<$0.01";
  return `$${cost.toFixed(2)}`;
}

// ── Sub-components ─────────────────────────────────────────────────────────────

export function OutcomeBadge({ outcome }: { outcome: string | undefined }) {
  if (!outcome) {
    return (
      <span className="text-[10px] px-1.5 py-0.5 bg-amber-500/10 text-amber-400 border border-amber-500/30 rounded-sm flex-shrink-0">
        Pending
      </span>
    );
  }
  if (outcome === "fully_achieved" || outcome === "mostly_achieved") {
    return (
      <span className="text-[10px] px-1.5 py-0.5 bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 rounded-sm flex-shrink-0">
        Achieved
      </span>
    );
  }
  if (outcome === "partially_achieved") {
    return (
      <span className="text-[10px] px-1.5 py-0.5 bg-amber-500/15 text-amber-400 border border-amber-500/30 rounded-sm flex-shrink-0">
        Partial
      </span>
    );
  }
  return (
    <span className="text-[10px] px-1.5 py-0.5 bg-zinc-800 text-zinc-500 border border-zinc-700 rounded-sm flex-shrink-0">
      Not achieved
    </span>
  );
}

function StatusIndicator({ status }: { status: string }) {
  if (status === "active") {
    return (
      <span className="relative flex h-2.5 w-2.5 flex-shrink-0">
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-75" />
        <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
      </span>
    );
  }
  if (status === "idle") {
    return <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500 flex-shrink-0" />;
  }
  if (status === "completed") {
    return <span className="inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500/40 flex-shrink-0" />;
  }
  return <span className="inline-flex h-2.5 w-2.5 rounded-full bg-red-500/60 flex-shrink-0" />;
}

export function ToolBadge({ tool }: { tool: string }) {
  return (
    <span className="text-[10px] px-2 py-1 border border-zinc-700 rounded-sm text-zinc-400 flex-shrink-0 font-mono">
      {getToolLabel(tool)}
    </span>
  );
}

export function TaskTypeBadge({ type }: { type: string }) {
  const colors: Record<string, string> = {
    implementation: "bg-indigo-500/15 text-indigo-400",
    testing: "bg-emerald-500/15 text-emerald-400",
    "code-review": "bg-violet-500/15 text-violet-400",
    refactoring: "bg-orange-500/15 text-orange-400",
    planning: "bg-amber-500/15 text-amber-400",
    research: "bg-blue-400/15 text-blue-400",
  };
  const style = colors[type] ?? "bg-zinc-800 text-zinc-500";

  return (
    <span className={`text-[10px] px-2 py-0.5 rounded-sm uppercase flex-shrink-0 ${style}`}>
      {type}
    </span>
  );
}

function WorkflowAction({ action, isLatest }: { action: ToolkitAction; isLatest?: boolean }) {
  const icons: Record<string, string> = { skill: "S", agent: "A", hook: "H" };
  const colors: Record<string, string> = {
    skill: "text-violet-400 border-violet-500/30 bg-violet-500/10",
    agent: "text-indigo-400 border-indigo-500/30 bg-indigo-500/10",
    hook: "text-orange-400 border-orange-500/30 bg-orange-500/10",
  };

  return (
    <div className={`flex items-center gap-2 ${isLatest ? "animate-pulse" : ""}`}>
      <span className={`text-[10px] w-5 h-5 flex items-center justify-center border rounded-sm flex-shrink-0 ${colors[action.type] ?? "text-zinc-400 border-zinc-700 bg-zinc-800"}`}>
        {icons[action.type]}
      </span>
      <span className={`font-mono text-xs ${isLatest ? "text-zinc-100" : "text-zinc-300"}`}>
        {action.name}
      </span>
      {action.detail && (
        <span className={`font-mono text-xs ${isLatest ? "text-zinc-300" : "text-zinc-500"}`}>
          ({action.detail})
        </span>
      )}
    </div>
  );
}

function PhaseTimeline({ phases }: { phases: SessionPhase[] }) {
  if (phases.length === 0) return null;

  return (
    <div className="space-y-1.5">
      <span className="text-[10px] text-zinc-500 uppercase tracking-wider">Phases</span>
      <div className="flex items-center gap-0">
        {phases.map((phase, i) => (
          <div key={`phase-${phase.startTime}-${i}`} className="flex items-center">
            <div className="flex flex-col items-center gap-0.5 px-2 py-1 rounded-sm border border-zinc-800/40 bg-zinc-900/30">
              <TaskTypeBadge type={phase.taskType} />
              <span className="font-mono text-[9px] text-zinc-400 truncate max-w-[120px]" title={phase.prompt}>
                {phase.prompt.slice(0, 30)}{phase.prompt.length > 30 ? "..." : ""}
              </span>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[9px] text-zinc-500 tabular-nums">{phase.toolCalls} ops</span>
                <span className="font-mono text-[9px] text-zinc-500 tabular-nums">{phase.filesModified} files</span>
                <span className="font-mono text-[9px] text-amber-400 tabular-nums">{formatCost(phase.costUsd)}</span>
              </div>
            </div>
            {i < phases.length - 1 && (
              <svg width="16" height="10" viewBox="0 0 16 10" className="flex-shrink-0">
                <line x1="0" y1="5" x2="10" y2="5" stroke="rgb(99,102,241)" strokeWidth="1" strokeOpacity="0.4" />
                <polygon points="10,2 16,5 10,8" fill="rgb(99,102,241)" fillOpacity="0.4" />
              </svg>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Session Row ────────────────────────────────────────────────────────────────

export function SessionRow({
  session,
  index,
  total,
  runId,
}: {
  session: SessionSnapshot;
  index: number;
  total: number;
  /** Deep-link: when this session belongs to an orchestrate run (sessions.run_id) */
  runId?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const isActive = session.status === "active";
  const isIdle = session.status === "idle";
  const isOpen = isActive || isIdle;

  return (
    <div
      className={`border-b border-zinc-800/50 last:border-b-0 relative overflow-hidden ${
        isActive ? "border-l-[3px] border-l-emerald-500/60"
          : isIdle ? "border-l-[3px] border-l-amber-500/40"
          : "border-l-[3px] border-l-transparent"
      }`}
    >
      {/* Compact row */}
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-zinc-800/30 transition-colors text-left"
      >
        <StatusIndicator status={session.status} />
        <span className="font-mono text-xs text-zinc-600 tabular-nums w-5 text-right flex-shrink-0">
          {total - index}
        </span>
        <ToolBadge tool={session.tool} />
        <TaskTypeBadge type={session.taskType} />

        {/* Summary + latest activity */}
        <div className="flex flex-col flex-1 min-w-0">
          <span className="font-mono text-[10px] text-zinc-300 truncate">
            {session.summary}
          </span>
          {isOpen && session.latestActivity && (
            <span className={`font-mono text-[9px] truncate ${isActive ? "text-indigo-400/70" : "text-amber-400/60"}`}>
              {isActive ? "▸ " : "◦ "}{session.latestActivity}
            </span>
          )}
        </div>

        {/* Deep-link: "Part of run #X" pill (US-6 / plan item 20) */}
        {runId && (
          <a
            href={`/runs/${encodeURIComponent(runId)}`}
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-indigo-950/30 border border-indigo-800 text-[10px] text-indigo-400 hover:text-indigo-300 flex-shrink-0"
            aria-label={`View orchestrate run ${runId.slice(0, 8)}`}
            data-testid="session-row-run-pill"
          >
            &#8618; run #{runId.slice(0, 6)}
          </a>
        )}

        {/* Toolkit activity counts */}
        {session.workflow.length > 0 && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {(() => {
              const skills = session.workflow.filter((a) => a.type === "skill");
              const agents = session.workflow.filter((a) => a.type === "agent");
              const hooks = session.workflow.filter((a) => a.type === "hook");
              const latest = session.workflow[session.workflow.length - 1];
              return (
                <>
                  {isActive && latest && (
                    <span className="font-mono text-xs text-violet-400 whitespace-nowrap animate-pulse">
                      {latest.type === "skill" ? "S" : latest.type === "agent" ? "A" : "H"}:{latest.name}
                    </span>
                  )}
                  {skills.length > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 bg-violet-500/10 text-violet-400 border border-violet-500/30 rounded-sm">
                      {skills.length}S
                    </span>
                  )}
                  {agents.length > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 bg-indigo-500/10 text-indigo-400 border border-indigo-500/30 rounded-sm">
                      {agents.length}A
                    </span>
                  )}
                  {hooks.length > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 bg-orange-500/10 text-orange-400 border border-orange-500/30 rounded-sm">
                      {hooks.length}H
                    </span>
                  )}
                </>
              );
            })()}
          </div>
        )}

        {/* Cost */}
        <span className="font-mono text-sm text-amber-400 whitespace-nowrap tabular-nums">
          {formatCost(session.costUsd)}
        </span>

        {/* Outcome badge — only for completed sessions */}
        {!isOpen && (
          <OutcomeBadge outcome={session.facets?.outcome} />
        )}

        {/* Status label for idle sessions */}
        {isIdle && (
          <span className="text-[10px] px-1.5 py-0.5 bg-amber-500/10 text-amber-400 border border-amber-500/30 rounded-sm flex-shrink-0">
            Idle
          </span>
        )}

        {/* Elapsed / Live Timer */}
        {isOpen ? (
          <LiveTimer startTime={session.startTime} isActive={isActive} />
        ) : (
          <span className="font-mono text-xs text-zinc-500 whitespace-nowrap tabular-nums">
            {formatElapsed(session.elapsedSecs)}
          </span>
        )}

        {/* Start time */}
        <span className="font-mono text-[10px] text-zinc-600 whitespace-nowrap tabular-nums w-12 text-right flex-shrink-0">
          {new Date(session.startTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </span>

        {/* Expand chevron */}
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          className={`text-zinc-600 transition-transform duration-200 flex-shrink-0 ${expanded ? "rotate-90" : ""}`}
        >
          <path d="M3 1L7 5L3 9" stroke="currentColor" strokeWidth="1.5" fill="none" />
        </svg>
      </button>

      {/* Expanded view */}
      {expanded && (
        <div className="px-4 pb-4 pt-1">
          <div className="space-y-3 min-w-0">
            <p className="font-mono text-sm text-zinc-300 leading-relaxed">
              {session.summary}
            </p>

            {/* Workflow timeline */}
            {session.workflow.length > 0 ? (
              <div className="border-l-2 border-zinc-800/50 pl-3 space-y-2 ml-1">
                {session.workflow.map((action, i) => (
                  <WorkflowAction key={`${action.type}-${action.name}-${i}`} action={action} isLatest={isActive && i === session.workflow.length - 1} />
                ))}
              </div>
            ) : (
              <p className="font-mono text-xs text-zinc-600 italic">
                No toolkit skills or agents invoked
              </p>
            )}

            {/* Phase Timeline */}
            {session.phases.length > 1 && (
              <PhaseTimeline phases={session.phases} />
            )}

            {/* Subagents */}
            {session.subagents.length > 0 && (
              <div className="mt-2 space-y-1.5">
                <span className="text-[10px] text-zinc-500 uppercase tracking-wider">Subagents</span>
                {session.subagents.map((sa) => (
                  <div
                    key={sa.id}
                    className={`flex items-center gap-2 px-2.5 py-1.5 rounded-sm border transition-all duration-500 ${
                      sa.status === "active"
                        ? "border-indigo-500/40 bg-indigo-500/5"
                        : "border-zinc-800/20 bg-zinc-900/20 opacity-40"
                    }`}
                  >
                    {sa.status === "active" ? (
                      <span className="relative flex h-2 w-2 flex-shrink-0">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-500 opacity-75" />
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-indigo-500" />
                      </span>
                    ) : (
                      <span className="inline-flex h-2 w-2 rounded-full bg-zinc-700 flex-shrink-0" />
                    )}
                    <span className="font-mono text-[10px] text-indigo-400/80">{sa.id}</span>
                    {sa.status === "active" && sa.lastTool && (
                      <span className="font-mono text-[10px] text-violet-400 animate-pulse">
                        {sa.lastTool}{sa.lastFile ? ` → ${sa.lastFile}` : ""}
                      </span>
                    )}
                    <span className="font-mono text-[10px] text-zinc-500 ml-auto tabular-nums">{sa.toolCalls} ops</span>
                    <span className="font-mono text-[10px] text-zinc-500 tabular-nums">{sa.filesModified} files</span>
                    <span className="font-mono text-[10px] text-zinc-500 tabular-nums">{formatElapsed(sa.elapsedSecs)}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Activity Ticker */}
            {session.latestActivity && (
              <div className={`border-l-2 pl-3 mt-2 ${
                isActive ? "border-indigo-500/40 animate-pulse"
                  : isIdle ? "border-amber-500/30"
                  : "border-zinc-800/40"
              }`}>
                <span className={`text-[10px] uppercase tracking-wider ${
                  isActive ? "text-indigo-400"
                    : isIdle ? "text-amber-400"
                    : "text-zinc-500"
                }`}>
                  {isActive ? "Live" : isIdle ? "Waiting for input" : "Last action"}
                </span>
                <p className="font-mono text-xs text-zinc-400 leading-relaxed mt-1 truncate">
                  {session.latestActivity}
                </p>
              </div>
            )}

            {/* Result / Outcome */}
            {session.result && (
              <div className="border-l-2 border-emerald-500/30 pl-3 mt-2">
                <span className="text-[10px] text-emerald-400 uppercase tracking-wider">Outcome</span>
                <p className="font-mono text-[11px] text-zinc-300 leading-relaxed mt-1">
                  {session.result}
                </p>
              </div>
            )}

            {/* Model + Session ID */}
            <div className="flex items-center gap-3 pt-1">
              <span className="text-[10px] text-zinc-500 uppercase">
                {session.model}
              </span>
              <span className="font-mono text-xs text-zinc-600 truncate">
                {session.sessionId}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
