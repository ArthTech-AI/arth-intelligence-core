export const dynamic = "force-dynamic";
export const revalidate = 0;

import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getProjectById } from "@/lib/queries";
import { getProjectTraces, formatDuration, formatCost } from "@/lib/queries-traces";
import type { TraceRowWithLifecycle } from "@/lib/queries-traces";
import { OutcomeBadge } from "@/components/waterfall/outcome-badge";
import { ErrorsInFlowPill } from "@/components/waterfall/errors-in-flow-pill";
import { Timestamp } from "@/components/shared/timestamp";
import type { Outcome } from "@/lib/traces-schema";

// ─── Types ────────────────────────────────────────────────────────────────────

interface PageProps {
  params: Promise<{ id: string }>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getToolIcon(tool: string | null): string {
  if (!tool) return "○";
  if (tool.includes("claude")) return "◈";
  if (tool.includes("codex")) return "◉";
  if (tool.includes("cursor")) return "◇";
  if (tool.includes("gemini")) return "◆";
  return "○";
}

function DurationBar({ durationMs, maxDurationMs }: { durationMs: number | null; maxDurationMs: number }) {
  const pct = durationMs && maxDurationMs > 0
    ? Math.max(2, (durationMs / maxDurationMs) * 100)
    : 0;

  return (
    <div className="w-16 h-1.5 bg-zinc-800 rounded-sm overflow-hidden flex-shrink-0">
      <div
        className="h-full bg-indigo-500/60 rounded-sm transition-none"
        style={{ width: `${pct}%`, transform: "translate3d(0,0,0)" }}
      />
    </div>
  );
}

// ─── Row ─────────────────────────────────────────────────────────────────────

interface SessionRowProps {
  trace: TraceRowWithLifecycle;
  maxDurationMs: number;
}

function SessionRow({ trace, maxDurationMs }: SessionRowProps) {
  const tool = trace.tool ?? "—";
  const icon = getToolIcon(trace.tool);
  const skill = trace.skillName;
  const startedAt = trace.startedAt;
  const isLive = !trace.endedAt;

  const sessionHref = trace.sessionId
    ? `/sessions/${encodeURIComponent(trace.sessionId)}`
    : `/traces/${trace.traceId}`;

  return (
    <Link
      href={sessionHref}
      className="group flex items-center gap-4 px-4 py-2.5 hover:bg-zinc-800/50 transition-colors duration-100 focus:outline-none focus:bg-zinc-800/60 focus:ring-1 focus:ring-indigo-500/20 border-b border-zinc-800/40 last:border-0"
      aria-label={`Session ${trace.traceId.slice(0, 8)} — ${tool}`}
    >
      {/* Tool icon */}
      <span className="text-zinc-600 text-sm flex-shrink-0 w-4 text-center font-mono">
        {icon}
      </span>

      {/* Main info */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="num font-mono text-xs text-zinc-400">
            #{trace.traceId.slice(0, 8)}
          </span>
          {skill && (
            <span className="text-[10px] text-indigo-400 bg-indigo-500/10 border border-indigo-500/20 rounded-sm px-1.5 py-0.5">
              {skill}
            </span>
          )}
          {isLive && (
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500 pulse-dot" />
              <span className="text-[10px] text-emerald-400">Live</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-3 mt-0.5">
          <span className="text-[10px] text-zinc-500">{tool}</span>
          {startedAt && (
            <Timestamp date={startedAt} className="text-[10px] text-zinc-600" />
          )}
        </div>
      </div>

      {/* Stats */}
      <div className="hidden sm:flex items-center gap-4 flex-shrink-0">
        <span className="num text-[10px] text-zinc-500 w-12 text-right">
          {trace.spanCount ?? 0} spans
        </span>

        <div className="flex items-center gap-2">
          <DurationBar durationMs={trace.durationMs} maxDurationMs={maxDurationMs} />
          <span className="num text-[10px] text-zinc-400 w-10 text-right">
            {formatDuration(trace.durationMs)}
          </span>
        </div>

        <span className="num text-[10px] text-amber-400/80 w-12 text-right">
          {formatCost(trace.costUsd)}
        </span>

        <div className="flex items-center gap-1.5 w-36">
          <OutcomeBadge
            outcome={trace.outcome as Outcome}
            lifecycleState={trace.lifecycleState}
          />
          <ErrorsInFlowPill errorCount={trace.errorCount ?? 0} />
        </div>
      </div>

      {/* Arrow */}
      <span className="text-zinc-700 group-hover:text-zinc-400 transition-colors duration-100 text-xs flex-shrink-0">
        →
      </span>
    </Link>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function ProjectSessionsPage({ params }: PageProps) {
  const { id: rawId } = await params;
  // Slug project ids (owner/repo, #112) arrive percent-encoded in the URL.
  const id = decodeURIComponent(rawId);

  const [project, traces] = await Promise.all([
    getProjectById(id),
    getProjectTraces(id, 100),
  ]);

  if (!project) {
    return (
      <div className="p-6 space-y-4 animate-enter">
        <nav className="flex items-center gap-1.5">
          <Link href="/" className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors">
            {orchestrateUiEnabled() ? "Observability" : "Hub"}
          </Link>
          <span className="text-zinc-700 text-xs">/</span>
          <span className="text-xs text-zinc-400">Sessions</span>
        </nav>
        <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-8 text-center">
          <p className="text-sm text-zinc-500">Project not found.</p>
          <Link href="/" className="text-xs text-indigo-400 hover:text-indigo-300 mt-2 inline-block">
            Back to Hub
          </Link>
        </div>
      </div>
    );
  }

  const maxDurationMs = Math.max(1, ...traces.map((t) => t.durationMs ?? 0));

  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Header */}
      <div className="space-y-1">
        <nav className="flex items-center gap-1.5" aria-label="Breadcrumb">
          <Link href="/" className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors">
            {orchestrateUiEnabled() ? "Observability" : "Hub"}
          </Link>
          <span className="text-zinc-700 text-xs">/</span>
          <Link
            href={`/project/${encodeURIComponent(id)}`}
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            {project.name}
          </Link>
          <span className="text-zinc-700 text-xs">/</span>
          <span className="text-xs text-zinc-400">Sessions</span>
        </nav>

        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-lg font-semibold text-zinc-100">{project.name}</h1>
            <p className="text-xs text-zinc-500 mt-0.5">
              <span className="num">{traces.length}</span>{" "}
              session{traces.length !== 1 ? "s" : ""} recorded
            </p>
          </div>
        </div>
      </div>

      {/* Session list */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        {/* Table header */}
        <div className="hidden sm:flex items-center gap-4 px-4 py-2 border-b border-zinc-800 text-[9px] text-zinc-600 uppercase tracking-widest">
          <span className="w-4" />
          <span className="flex-1">Session</span>
          <span className="w-12 text-right">Spans</span>
          <span className="w-28">Duration</span>
          <span className="w-12 text-right">Cost</span>
          <span className="w-36">Outcome</span>
          <span className="w-4" />
        </div>

        {traces.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 space-y-4">
            <div className="w-12 h-12 rounded-full bg-zinc-900 border border-zinc-800 flex items-center justify-center">
              <span className="text-zinc-600 text-xl">⊙</span>
            </div>
            <div className="text-center space-y-1.5 max-w-sm">
              <p className="text-sm font-medium text-zinc-400">No sessions recorded yet.</p>
              <p className="text-xs text-zinc-600">
                Run a Claude Code session with{" "}
                <code className="font-mono text-indigo-400">
                  OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319
                </code>{" "}
                to capture the first one.
              </p>
            </div>
          </div>
        ) : (
          <div role="list" aria-label="Sessions">
            {traces.map((trace) => (
              <SessionRow
                key={trace.traceId}
                trace={trace}
                maxDurationMs={maxDurationMs}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
