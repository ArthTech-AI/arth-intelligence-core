/**
 * Client-safe types, formatters, and HTTP mutation wrappers for the sessions UI.
 *
 * Anything in this file MUST NOT transitively import the postgres driver or
 * `@arth/engine` — it is consumed by `"use client"` components that bundle for
 * the browser. Server-only DB queries live in `./queries-sessions` (which has
 * an `import "server-only"` guard).
 */

import type { SessionSegmentRow as StoredSegmentRow, SpanRow } from "./traces-schema";
import { engineAuthHeaders } from "./engine-auth";

/**
 * A session_segments row as the UI sees it. `costUsd` is re-priced on read by
 * exact model id (lib/reprice-facts.ts) and is null when no turn could be priced
 * (unregistered model), so it is widened from the stored NOT NULL column.
 */
export type SessionSegmentRow = Omit<StoredSegmentRow, "costUsd"> & { costUsd: number | null };
export type { SpanRow };

// ─── Live segment detection ───────────────────────────────────────────────────

const LIVE_WINDOW_MS = 60_000; // 60s
const STALE_WINDOW_MS = 12 * 60 * 1000; // 12 min — matches engine ARTH_IDLE_THRESHOLD_MS

export function isSegmentLive(segment: SessionSegmentRow): boolean {
  if (segment.endedAt !== null) return false;
  const now = Date.now();
  const lastActivity = segment.lastActivityAt.getTime();
  return now - lastActivity < LIVE_WINDOW_MS;
}

/**
 * Three-state lifecycle classification (M3.1 / #53).
 *
 *   live         — segment is open AND received a span within the last 60s
 *   idle         — segment is open but quiet; either between LIVE_WINDOW_MS and
 *                  STALE_WINDOW_MS, or open but past STALE_WINDOW_MS without
 *                  the reconciler having closed it yet
 *   stale-crashed — segment is open AND last activity > STALE_WINDOW_MS ago.
 *                  The reconciler will close this within 60s; surfacing it
 *                  early gives the user immediate signal that CC likely quit.
 *   ended        — segment.endedAt is set (closed by any boundary trigger)
 *
 * The engine never emits a `crashed` boundary_reason today — this is a
 * dashboard-side computation purely from segment.endedAt + lastActivityAt
 * (per #53 acceptance: "three-state live indicator").
 */
export type SegmentLifecycle = "live" | "idle" | "stale-crashed" | "ended";

export function classifySegmentLifecycle(segment: SessionSegmentRow): SegmentLifecycle {
  if (segment.endedAt !== null) return "ended";
  const sinceActivity = Date.now() - segment.lastActivityAt.getTime();
  if (sinceActivity < LIVE_WINDOW_MS) return "live";
  if (sinceActivity < STALE_WINDOW_MS) return "idle";
  return "stale-crashed";
}

/**
 * Compute the idle gap between two consecutive segments (M3.1 / #53).
 *
 * Returns the duration in ms between `prev.endedAt` and `next.startedAt`.
 * Returns null if `prev` is still open (no measurable gap) or if either
 * timestamp is missing. The renderer only shows a divider when the gap is
 * positive (the next segment started after the previous one closed).
 */
export function computeIdleGapMs(
  prev: SessionSegmentRow,
  next: SessionSegmentRow,
): number | null {
  if (prev.endedAt === null) return null;
  const gap = next.startedAt.getTime() - prev.endedAt.getTime();
  return gap > 0 ? gap : null;
}

/**
 * Human-readable explanation of every boundary_reason value (M3.1 / #53).
 * Used as tooltip text on <BoundaryBadge>.
 */
export function describeBoundaryReason(reason: string): string {
  const map: Record<string, string> = {
    session_start: "First span of this session segment",
    idle_gap: "Closed because no spans landed for >12 min (idle threshold)",
    pr_complete: "Closed because the /pr skill completed successfully",
    context_restart: "Closed because the agent advised a context restart",
    session_end: "Closed because Claude Code emitted a SessionEnd event (user quit)",
    manual: "Closed manually via /sessions UI",
  };
  return map[reason] ?? `Boundary reason: ${reason}`;
}

/**
 * Human-readable explanation of every lifecycle state (M3.1 / #53).
 * Used as tooltip text on the live indicator chip.
 */
export function describeLifecycle(state: SegmentLifecycle): string {
  const map: Record<SegmentLifecycle, string> = {
    live: "A span landed in the last 60 seconds",
    idle: "Open but no recent activity (within idle threshold)",
    "stale-crashed":
      "Open but no spans for >12 min — Claude Code likely quit; reconciler will close within 60s",
    ended: "This segment has been closed",
  };
  return map[state];
}

// ─── Mutation HTTP wrappers (call the engine's REST API) ─────────────────────

const ENGINE_URL =
  typeof process !== "undefined"
    ? (process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:4319")
    : "http://localhost:4319";

async function enginePost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${ENGINE_URL}${path}`, {
    method: "POST",
    headers: engineAuthHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => `HTTP ${res.status}`);
    throw new Error(text || `HTTP ${res.status}`);
  }

  return res.json() as Promise<T>;
}

async function engineGet<T>(path: string): Promise<T | null> {
  const res = await fetch(`${ENGINE_URL}${path}`, { headers: engineAuthHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) {
    const text = await res.text().catch(() => `HTTP ${res.status}`);
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export interface SegmentDetailResponse {
  segment: SessionSegmentRow;
  spans: SpanRow[];
}

export async function fetchSegmentDetail(
  sessionId: string,
  segmentIdx: number,
): Promise<SegmentDetailResponse | null> {
  return engineGet<SegmentDetailResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/segments/${segmentIdx}`,
  );
}

export interface MergeResult {
  segment: SessionSegmentRow;
  warning?: string;
}

export interface SplitResult {
  segments: [SessionSegmentRow, SessionSegmentRow];
}

export interface ResetResult {
  rebuiltSegmentCount: number;
}

export async function mergeSegments(
  sessionId: string,
  fromIdx: number,
  toIdx: number,
): Promise<MergeResult> {
  return enginePost<MergeResult>(
    `/api/sessions/${encodeURIComponent(sessionId)}/segments/merge`,
    { fromIdx, toIdx },
  );
}

export async function splitSegment(
  sessionId: string,
  segmentIdx: number,
  splitAtSpanId: string,
): Promise<SplitResult> {
  return enginePost<SplitResult>(
    `/api/sessions/${encodeURIComponent(sessionId)}/segments/split`,
    { segmentIdx, splitAtSpanId },
  );
}

export async function resetSegments(sessionId: string): Promise<ResetResult> {
  return enginePost<ResetResult>(
    `/api/sessions/${encodeURIComponent(sessionId)}/segments/reset`,
    {},
  );
}

// ─── Format helpers ───────────────────────────────────────────────────────────

export function formatSegmentDuration(ms: number | null): string {
  if (!ms) return "—";
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = (secs % 60).toFixed(0);
  return `${mins}m ${rem}s`;
}

export function formatSegmentCost(usd: number | null): string {
  if (!usd) return "—";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export type BoundaryReason =
  | "session_start"
  | "idle_gap"
  | "pr_complete"
  | "context_restart"
  | "session_end"
  | "manual";

export function formatBoundaryReason(reason: string): string {
  const map: Record<string, string> = {
    session_start: "Session start",
    idle_gap: "Idle gap",
    pr_complete: "PR complete",
    context_restart: "Context restart",
    session_end: "Session end",
    manual: "Manual",
  };
  return map[reason] ?? reason;
}

export function formatTimestamp(date: Date | null): string {
  if (!date) return "—";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
