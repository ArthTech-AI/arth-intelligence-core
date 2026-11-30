import "server-only";

import { eq, desc, and, sql } from "drizzle-orm";
import { sessionSegments, spans, traces } from "./traces-schema";
import type { SessionSegmentRow, SpanRow } from "./traces-schema";
import { repricedSegmentCosts } from "./reprice-facts";
import { getDb } from "./db";
import { isSegmentLive } from "./sessions-shared";
import type { SessionSegmentRow as UiSegmentRow } from "./sessions-shared";

// ─── Experiment label query (FIX-A: replaces server-side self-fetch) ──────────

export interface ExperimentLabelRow {
  label: string;
  traceCount: number;
  firstSeen: string; // ISO datetime
  lastSeen: string;  // ISO datetime
}

export const OBSERVER_ONLY_LABEL = "baseline (observer-only)";

// Cap auto-* labels (auto-baseline-…, auto-toolkit-…) to N most recent in the
// returned list. Manual labels (anything not prefixed `auto-`) are never
// capped — users explicitly named them and expect to see them all.
// Pass includeArchived=true to bypass the cap.
const AUTO_TAG_CAP = 12;
const AUTO_TAG_PREFIX = "auto-";

function applyAutoTagCap(rows: ExperimentLabelRow[], includeArchived: boolean): ExperimentLabelRow[] {
  if (includeArchived) return rows;
  let autoKept = 0;
  return rows.filter((r) => {
    if (!r.label.startsWith(AUTO_TAG_PREFIX)) return true;
    if (autoKept < AUTO_TAG_CAP) {
      autoKept++;
      return true;
    }
    return false;
  });
}

/**
 * List distinct arth.experiment labels with trace counts + first/last seen.
 * Also surfaces a virtual `baseline (observer-only)` label aggregating traces
 * with arth.observe_only=true but no explicit arth.experiment (claude-agents
 * PR #376 OTEL_OBSERVE_ONLY mode).
 * Call directly from server components — avoids the self-fetch anti-pattern.
 * @param sinceISO  ISO datetime string. If undefined, defaults to 7 days ago.
 * @param includeArchived  if true, return all auto-* labels; default false caps to AUTO_TAG_CAP.
 */
export async function listExperimentLabels(
  sinceISO?: string,
  includeArchived: boolean = false,
): Promise<ExperimentLabelRow[]> {
  // postgres-js doesn't auto-convert Date in sql`` template params; pass ISO string.
  const since = (sinceISO ? new Date(sinceISO) : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)).toISOString();
  const db = getDb();
  // Labels can live in either traces (toolkit-hooked runs) or metrics
  // (no-toolkit baselines where only CC native OTEL emits). UNION the two
  // sources so a metric-only label still appears in the dropdown, then
  // GROUP BY label at the end so the same label spanning both tables is
  // de-duplicated. trace_count for a metric-only label is the count of
  // distinct sessions in the metric stream (best available proxy).
  const rows = await db.execute<{
    label: string;
    trace_count: number;
    first_seen: Date | string | null;
    last_seen: Date | string | null;
  }>(sql`
    SELECT
      label,
      SUM(trace_count)::int  AS trace_count,
      MIN(first_seen)        AS first_seen,
      MAX(last_seen)         AS last_seen
    FROM (
      SELECT
        attributes->>'arth.experiment'  AS label,
        COUNT(*)::int                   AS trace_count,
        MIN(started_at)                 AS first_seen,
        MAX(started_at)                 AS last_seen
      FROM traces
      WHERE
        attributes ? 'arth.experiment'
        AND started_at >= ${since}
      GROUP BY attributes->>'arth.experiment'

      UNION ALL

      SELECT
        attributes->>'arth.experiment'        AS label,
        COUNT(DISTINCT session_id_attr)::int  AS trace_count,
        MIN(ingested_at)                      AS first_seen,
        MAX(ingested_at)                      AS last_seen
      FROM metrics
      WHERE
        attributes ? 'arth.experiment'
        AND ingested_at >= ${since}
      GROUP BY attributes->>'arth.experiment'

      UNION ALL

      SELECT
        ${OBSERVER_ONLY_LABEL}::text    AS label,
        COUNT(*)::int                   AS trace_count,
        MIN(started_at)                 AS first_seen,
        MAX(started_at)                 AS last_seen
      FROM traces
      WHERE
        attributes ? 'arth.observe_only'
        AND NOT (attributes ? 'arth.experiment')
        AND started_at >= ${since}
      HAVING COUNT(*) > 0
    ) AS combined
    GROUP BY label
    ORDER BY MAX(last_seen) DESC NULLS LAST
  `);
  const all = Array.from(rows).map((r) => ({
    label: String(r.label ?? ""),
    traceCount: Number(r.trace_count ?? 0),
    firstSeen: r.first_seen instanceof Date ? r.first_seen.toISOString() : String(r.first_seen ?? ""),
    lastSeen: r.last_seen instanceof Date ? r.last_seen.toISOString() : String(r.last_seen ?? ""),
  }));
  return applyAutoTagCap(all, includeArchived);
}

// ─── Session marker query (FIX-B: populates markers prop on AgentDagCanvas) ───

export interface SessionMarker {
  spanId: string;
  label: string;
  timestampNs: bigint;
}

/**
 * Returns all arth.marker.label spans for a given session.
 * Used to render amber ◆ glyph overlays in AgentDagCanvas.
 */
export async function getSessionMarkers(sessionId: string): Promise<SessionMarker[]> {
  const db = getDb();
  // Find trace IDs for this session, then query marker spans
  const traceRows = await db
    .select({ traceId: traces.traceId })
    .from(traces)
    .where(sql`${traces.sessionId} = ${sessionId}`);

  if (traceRows.length === 0) return [];

  const traceIds = traceRows.map((t) => t.traceId);
  const markerSpans = await db
    .select({
      spanId: spans.spanId,
      startNs: spans.startNs,
      attributes: spans.attributes,
    })
    .from(spans)
    .where(
      sql`${spans.traceId} IN (${sql.join(traceIds.map((id) => sql`${id}`), sql`, `)})
        AND ${spans.attributes} ? 'arth.marker.label'`,
    )
    .orderBy(spans.seq);

  return markerSpans.map((s) => ({
    spanId: s.spanId,
    label: String((s.attributes as Record<string, unknown>)?.["arth.marker.label"] ?? ""),
    timestampNs: s.startNs ?? BigInt(0),
  }));
}

// Re-export client-safe helpers so existing server-page imports keep working.
// (Client components must import from "./sessions-shared" directly.)
export {
  isSegmentLive,
  mergeSegments,
  splitSegment,
  resetSegments,
  formatSegmentDuration,
  formatSegmentCost,
  formatBoundaryReason,
  formatTimestamp,
} from "./sessions-shared";
export type {
  SessionSegmentRow,
  SpanRow,
  MergeResult,
  SplitResult,
  ResetResult,
  BoundaryReason,
} from "./sessions-shared";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SessionSummary {
  sessionId: string;
  projectId: string | null;
  segmentCount: number;
  latestSegmentEndedAt: Date | null;
  latestSegmentLive: boolean;
}

/** A segment row whose cost is re-priced on read (null = no fact could be priced). */
export type RepricedSegmentRow = UiSegmentRow;

export interface SessionDetail {
  sessionId: string;
  projectId: string | null;
  segments: RepricedSegmentRow[];
}

export interface SegmentDetail {
  segment: RepricedSegmentRow;
  spans: SpanRow[];
}

// ─── Sessions list query ──────────────────────────────────────────────────────

/**
 * Get sessions with their segment summaries, optionally filtered by projectId.
 * Ordered by most recent activity first.
 */
export async function getSessionsWithSegments(
  projectId?: string,
  limit = 50,
  offset = 0,
): Promise<SessionSummary[]> {
  const db = getDb();

  const where = projectId ? eq(sessionSegments.projectId, projectId) : undefined;

  const rows = await db
    .select()
    .from(sessionSegments)
    .where(where)
    .orderBy(desc(sessionSegments.lastActivityAt));

  // Group by sessionId in application code for simplicity
  const bySession = new Map<string, SessionSegmentRow[]>();
  for (const row of rows) {
    const arr = bySession.get(row.sessionId) ?? [];
    arr.push(row);
    bySession.set(row.sessionId, arr);
  }

  const summaries: SessionSummary[] = [];
  for (const [sessionId, segs] of bySession) {
    const sorted = segs.sort((a, b) => b.segmentIdx - a.segmentIdx);
    const latest = sorted[0];
    summaries.push({
      sessionId,
      projectId: latest.projectId,
      segmentCount: segs.length,
      // "Last activity" column: prefer endedAt for closed segments,
      // fall back to lastActivityAt so still-open segments show their most
      // recent span time instead of rendering empty.
      latestSegmentEndedAt: latest.endedAt ?? latest.lastActivityAt,
      latestSegmentLive: isSegmentLive(latest),
    });
  }

  // Sort by latest activity, then paginate
  summaries.sort((a, b) => {
    const aTime = a.latestSegmentEndedAt?.getTime() ?? Date.now();
    const bTime = b.latestSegmentEndedAt?.getTime() ?? Date.now();
    return bTime - aTime;
  });

  return summaries.slice(offset, offset + limit);
}

// ─── Session detail query ─────────────────────────────────────────────────────

/**
 * Get a session with all its segments, ordered by segmentIdx ascending.
 */
export async function getSessionSegments(sessionId: string): Promise<SessionDetail | null> {
  const db = getDb();

  const segs = await db
    .select()
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId))
    .orderBy(sessionSegments.segmentIdx);

  if (segs.length === 0) return null;

  const repriced = await repricedSegmentCosts(db, segs);
  return {
    sessionId,
    projectId: segs[0].projectId,
    segments: segs.map((seg, i) => ({ ...seg, costUsd: repriced[i]! })),
  };
}

// ─── Segment detail query ─────────────────────────────────────────────────────

/**
 * Get a single segment with its spans.
 * Spans are resolved via the segment's trace_ids_csv IN-clause (EC-6 origin rule).
 */
export async function getSegmentDetail(
  sessionId: string,
  idx: number,
): Promise<SegmentDetail | null> {
  const db = getDb();

  const [segment] = await db
    .select()
    .from(sessionSegments)
    .where(
      and(
        eq(sessionSegments.sessionId, sessionId),
        eq(sessionSegments.segmentIdx, idx),
      ),
    );

  if (!segment) return null;

  let spanList: SpanRow[] = [];

  if (segment.traceIdsCsv) {
    const traceIds = segment.traceIdsCsv
      .split(",")
      .map((id: string) => id.trim())
      .filter(Boolean);

    if (traceIds.length > 0) {
      // Fetch spans for all trace_ids in this segment (EC-6 origin rule)
      spanList = await db
        .select()
        .from(spans)
        .where(sql`${spans.traceId} IN (${sql.join(traceIds.map((id: string) => sql`${id}`), sql`, `)})`)
        .orderBy(spans.seq);
    }
  } else {
    // Fallback: get spans via traces.sessionId + time window
    const traceRows = await db
      .select({ traceId: traces.traceId })
      .from(traces)
      .where(eq(traces.sessionId, sessionId));

    if (traceRows.length > 0) {
      const traceIds = traceRows.map((t: { traceId: string }) => t.traceId);
      spanList = await db
        .select()
        .from(spans)
        .where(sql`${spans.traceId} IN (${sql.join(traceIds.map((id: string) => sql`${id}`), sql`, `)})`)
        .orderBy(spans.seq);
    }
  }

  const [repricedCost] = await repricedSegmentCosts(db, [segment]);
  return { segment: { ...segment, costUsd: repricedCost! }, spans: spanList };
}
