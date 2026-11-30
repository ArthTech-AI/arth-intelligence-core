"use client";

import type { SessionSnapshot, GitState } from "@/lib/queries";
import { useState } from "react";
import { getToolConfig as getToolCfg } from "@/lib/tool-config";
import { SessionRow, formatCost } from "./session-row";
import { LiveSessionPoller } from "./live-session-poller";

// ── Types ──────────────────────────────────────────────────────────────────────

interface SessionActivityProps {
  sessions: SessionSnapshot[];
  gitState?: GitState | null;
  /** Project path for live polling. If omitted, polling is disabled. */
  projectPath?: string;
}

// ── Tool Legend ─────────────────────────────────────────────────────────────────

function ToolLegend({ sessions }: { sessions: SessionSnapshot[] }) {
  const tools = [...new Set(sessions.map((s) => s.tool))];
  if (tools.length === 0) return null;

  return (
    <div className="flex items-center gap-3">
      {tools.map((tool) => {
        const cfg = getToolCfg(tool);
        const count = sessions.filter((s) => s.tool === tool).length;
        return (
          <div key={tool} className="flex items-center gap-1.5">
            <span className={`inline-flex h-2 w-2 rounded-full ${cfg.dot}`} />
            <span className="font-mono text-xs text-zinc-500 uppercase">
              {cfg.label}
            </span>
            <span className="font-mono text-xs text-zinc-500">
              {count}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ── Main export ────────────────────────────────────────────────────────────────

export function SessionActivity({ sessions, gitState, projectPath }: SessionActivityProps) {
  if (projectPath) {
    return (
      <LiveSessionPoller initialSessions={sessions} projectPath={projectPath}>
        {(liveSessions, pollError) => (
          <SessionActivityInner sessions={liveSessions} gitState={gitState} pollError={pollError} />
        )}
      </LiveSessionPoller>
    );
  }

  return <SessionActivityInner sessions={sessions} gitState={gitState} pollError={false} />;
}

function SessionActivityInner({ sessions, gitState, pollError }: { sessions: SessionSnapshot[]; gitState?: GitState | null; pollError: boolean }) {
  const isOpenSession = (s: SessionSnapshot) => s.status === "active" || s.status === "idle";
  const activeSessions = sessions.filter((s) => s.status === "active");
  const idleSessions = sessions.filter((s) => s.status === "idle");
  const [showOlder, setShowOlder] = useState(false);

  const sortedSessions = [...sessions].sort((a, b) => {
    const aOpen = isOpenSession(a);
    const bOpen = isOpenSession(b);
    if (aOpen && !bOpen) return -1;
    if (bOpen && !aOpen) return 1;
    if (a.status === "active" && b.status === "idle") return -1;
    if (b.status === "active" && a.status === "idle") return 1;
    return new Date(b.startTime).getTime() - new Date(a.startTime).getTime();
  });

  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const recentSessions = sortedSessions.filter(
    (s) => isOpenSession(s) || new Date(s.startTime).getTime() > cutoff,
  );
  const olderSessions = sortedSessions.filter(
    (s) => !isOpenSession(s) && new Date(s.startTime).getTime() <= cutoff,
  );
  const visibleSessions = showOlder ? sortedSessions : recentSessions;

  const totalCost = sessions.some((s) => s.costUsd === null) ? null
    : sessions.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
  const totalToolCalls = sessions.reduce((sum, s) => sum + s.toolCalls, 0);

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-3 border-b border-zinc-800">
        <div className="flex items-center gap-3">
          <h3 className="text-xs font-medium text-zinc-200 uppercase tracking-wider">
            Sessions
          </h3>
          {activeSessions.length > 0 && (
            <span className="flex items-center gap-1.5 px-2 py-0.5 bg-emerald-500/10 border border-emerald-500/30 rounded-sm">
              <span className="relative flex h-1.5 w-1.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-75" />
                <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-500" />
              </span>
              <span className="text-[10px] text-emerald-400">
                {activeSessions.length} active
              </span>
            </span>
          )}
          {idleSessions.length > 0 && (
            <span className="flex items-center gap-1.5 px-2 py-0.5 bg-amber-500/10 border border-amber-500/30 rounded-sm">
              <span className="inline-flex h-1.5 w-1.5 rounded-full bg-amber-500" />
              <span className="text-[10px] text-amber-400">
                {idleSessions.length} idle
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-4">
          <ToolLegend sessions={sessions} />
          <span className="font-mono text-xs text-zinc-500">
            {sessions.length} sessions
          </span>
          <span className="font-mono text-xs text-zinc-500">
            {totalToolCalls} ops
          </span>
          <span className="font-mono text-xs text-amber-400">
            {formatCost(totalCost)}
          </span>
          {pollError && (
            <span className="text-[10px] text-red-400 border border-red-500/30 bg-red-500/10 px-1.5 py-0.5 rounded-sm" title="Live updates paused — network error">
              live updates paused
            </span>
          )}
        </div>
      </div>

      {/* Git State Bar */}
      {gitState && (
        <div className="flex items-center gap-3 px-3 py-1.5 border-b border-zinc-800/50 bg-zinc-950/30">
          <span className="font-mono text-xs text-indigo-400">{gitState.branch}</span>
          {gitState.uncommitted > 0 && (
            <span className="font-mono text-xs text-amber-400">{gitState.uncommitted} uncommitted</span>
          )}
          {gitState.unpushed > 0 && (
            <span className="font-mono text-xs text-orange-400">{gitState.unpushed} unpushed</span>
          )}
          {gitState.uncommitted === 0 && gitState.unpushed === 0 && (
            <span className="font-mono text-xs text-emerald-500/60">clean</span>
          )}
          {gitState.lastCommitMsg && (
            <span className="font-mono text-[10px] text-zinc-600 truncate flex-1 min-w-0">
              {gitState.lastCommitMsg}
            </span>
          )}
        </div>
      )}

      {/* Session list */}
      {sessions.length === 0 ? (
        <div className="px-4 py-10 text-center space-y-2">
          <p className="text-xs text-zinc-500 uppercase tracking-wider">
            No sessions
          </p>
          <p className="font-mono text-sm text-zinc-600">
            Run claude -p &quot;...&quot; to start
          </p>
        </div>
      ) : (
        <div>
          {visibleSessions.map((session, i) => (
            <SessionRow
              key={session.sessionId}
              session={session}
              index={i}
              total={visibleSessions.length}
              runId={session.runId}
            />
          ))}
          {!showOlder && olderSessions.length > 0 && (
            <button
              type="button"
              onClick={() => setShowOlder(true)}
              className="w-full px-3 py-2 text-center font-mono text-xs text-zinc-500 hover:text-zinc-300 transition-colors border-t border-zinc-800/50"
            >
              Show {olderSessions.length} older session{olderSessions.length !== 1 ? "s" : ""}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
