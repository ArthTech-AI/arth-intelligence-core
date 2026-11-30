import { SessionTreeRow } from "@/components/traces/session-tree-row";
import type { getSessionsWithSegmentsAndTraces } from "@/lib/queries-traces";

type Sessions = Awaited<ReturnType<typeof getSessionsWithSegmentsAndTraces>>;

/**
 * The project/session list table — the Observability lens body. Shared by the
 * flag-on Observability route (`/traces`). The flag-off Hub (`/`) keeps its own
 * inline copy so its HARD INVARIANT output is never affected by changes here.
 */
export function SessionsTable({ sessions }: { sessions: Sessions }) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
      <div className="hidden sm:flex items-center gap-4 px-4 py-2 border-b border-zinc-800 text-[9px] text-zinc-500 uppercase tracking-widest">
        <span className="w-3 flex-shrink-0" />
        <span className="flex-1">Project / Session</span>
        <span className="w-24 text-right">Segments</span>
        <span className="w-16 text-right hidden sm:block">Spans</span>
        <span className="w-20 text-right hidden sm:block">Duration</span>
        <span className="w-16 text-right hidden sm:block">Cost</span>
        <span className="w-28 text-right hidden md:block">Last activity</span>
      </div>

      {sessions.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 space-y-4">
          <div className="w-12 h-12 rounded-full bg-zinc-950 border border-zinc-800 flex items-center justify-center">
            <span className="text-zinc-600 text-xl">⊙</span>
          </div>
          <div className="text-center space-y-2 max-w-sm">
            <p className="text-sm font-medium text-zinc-400">No sessions yet</p>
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
          {sessions.map((session) => (
            <SessionTreeRow key={session.sessionId} session={session} />
          ))}
        </div>
      )}
    </div>
  );
}
