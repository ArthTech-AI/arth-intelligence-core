import { buildRunTimeline, resolveProxyLogPath, TranscriptReadError, timelineProjectsDir } from "@arth/engine";
import { getDb } from "@/lib/db";
import { StateNotice } from "./state-notice";
import { TurnTimeline } from "./turn-timeline";

export type TimelineErrorCode = "TranscriptReadError" | "DbError" | "Unknown";

const DB_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "CONNECTION_CLOSED", "CONNECT_TIMEOUT"]);

// Classify without exposing anything: only the coarse code ever reaches the page.
export function classifyTimelineError(err: unknown): TimelineErrorCode {
  if (err instanceof TranscriptReadError) return "TranscriptReadError";
  if (typeof err === "object" && err !== null) {
    const e = err as { name?: unknown; code?: unknown; cause?: unknown };
    if (e.name === "PostgresError" || (typeof e.code === "string" && DB_ERROR_CODES.has(e.code))) return "DbError";
    if (e.cause !== undefined && classifyTimelineError(e.cause) === "DbError") return "DbError";
  }
  return "Unknown";
}

// Server component: builds the read-model at request time (derived, never
// persisted) and hands the typed RunTimeline to the client timeline. Re-runs on
// every router.refresh() from SessionLiveRefresh, which is how live turns land.
// A read failure becomes a visible, FIXED-text notice: file paths, hosts and
// stacks are logged server-side only and never rendered.
export async function TurnTimelineSection({ sessionId }: { sessionId: string }) {
  try {
    const timeline = await buildRunTimeline(getDb(), sessionId, {
      proxyLogPath: resolveProxyLogPath(),
      // The transcripts the engine's watcher reads, not /root in the container (#296).
      projectsDir: timelineProjectsDir(),
    });
    return <TurnTimeline timeline={timeline} />;
  } catch (err) {
    const code = classifyTimelineError(err);
    console.error(`[run-explorer] timeline failed for session ${sessionId} (${code})`, err);
    return (
      <StateNotice tone="error" title="Run timeline unavailable" testId="run-explorer-error">
        Couldn&apos;t read this session&apos;s turns (code: {code}).
      </StateNotice>
    );
  }
}
