import { eq, desc, inArray, or, sql, and, gt } from "drizzle-orm";
import { traces, spans, sessionSegments } from "./traces-schema";
import { parseTraceIdsCsv } from "./trace-ids";
import { engineAuthHeaders } from "./engine-auth";
import { projects, loadTurnFactsForSessions, priceExtractedTurn, listPriceUsd } from "@arth/engine";
import { orchestrateUiEnabled } from "./orchestrate-flag";
import type {
  TraceRow,
  SpanRow,
  Outcome,
  LifecycleState,
  CostSource,
  BoundaryReason,
  SegmentationSource,
  SegmentWithTraces,
  SessionWithSegmentsAndTraces,
  SegmentTraceSummary,
} from "./traces-schema";
import { getDb } from "./db";
import { repricedSegmentCosts } from "./reprice-facts";

export type {
  TraceRow,
  SpanRow,
  Outcome,
  LifecycleState,
  CostSource,
  BoundaryReason,
  SegmentationSource,
  SegmentWithTraces,
  SessionWithSegmentsAndTraces,
  SegmentTraceSummary,
};

// ─── Lifecycle state derivation ───────────────────────────────────────────────

/**
 * Derive the query-time lifecycle state for a trace that has no outcome yet.
 * Returns undefined when outcome is already set (use outcome instead).
 *
 * Thresholds:
 *   < 2 min since lastSpanAt  → "live"
 *   2–30 min                  → "idle"
 *   > 30 min, no outcome      → "stale"
 */
export function deriveLifecycleState(
  lastSpanAt: Date | null,
  outcome: Outcome,
  nowMs = Date.now(),
): LifecycleState | undefined {
  // If the engine finalizer has written an outcome, lifecycle state does not apply.
  if (outcome !== null) return undefined;
  if (!lastSpanAt) return "stale";

  const ageMs = nowMs - lastSpanAt.getTime();

  if (ageMs < 2 * 60_000) return "live";
  if (ageMs < 30 * 60_000) return "idle";
  return "stale";
}

// ─── Trace detail query ───────────────────────────────────────────────────────

export interface TraceDetail {
  trace: TraceRow;
  spanList: SpanRow[];
  /** Query-time derived; undefined when outcome is set. */
  lifecycleState: LifecycleState | undefined;
}

export async function getTraceWithSpans(traceId: string): Promise<TraceDetail | null> {
  const db = getDb();

  const [trace] = await db.select().from(traces).where(eq(traces.traceId, traceId));
  if (!trace) return null;

  const spanList = await db
    .select()
    .from(spans)
    .where(eq(spans.traceId, traceId))
    .orderBy(spans.seq);

  const lifecycleState = deriveLifecycleState(
    trace.lastSpanAt ?? null,
    trace.outcome as Outcome,
  );

  return { trace, spanList, lifecycleState };
}

// ─── Paginated trace spans (issue #253) ───────────────────────────────────────
// getTraceWithSpans() above always loads every span for a trace — fine for
// small/medium traces but a 1,900+ span live session pays for the full scan
// on every load. This is an ADDITIVE, opt-in pagination path used by the
// interactive waterfall (Trace tab, /api/traces/:id) — getTraceWithSpans()
// itself is left untouched so callers that need full correctness (segment
// straddling-trace detection, the standalone /traces/:id page) keep working
// exactly as before.

export interface TraceSpansPage {
  traceId: string;
  traceDurationMs: number;
  /** Reference start time — computed from the FIRST page only (see below). */
  traceStartNs: bigint;
  spans: SpanRow[];
  /** seq of the last span in this page, for the next `cursor`; null = no more pages. */
  nextCursor: number | null;
  /** Total span count for the trace (from traces.span_count). */
  totalSpanCount: number;
}

export const DEFAULT_TRACE_SPANS_PAGE_LIMIT = 200;

/**
 * Fetch one page of spans for a trace, ordered by `seq` (global monotonic
 * insert-order column — the same ordering already used everywhere else spans
 * are rendered, e.g. getSegmentDetail).
 *
 * `traceStartNs` is only meaningful on the FIRST page (cursor == null): it's
 * the earliest `startNs` among the returned spans, used by the waterfall to
 * position bars relative to trace start. Since spans are ordered by seq and
 * seq correlates with insertion/start order for a single trace, page 1
 * reliably contains the true earliest span. Callers paginating past page 1
 * should keep using the traceStartNs from their first fetch.
 */
export async function getTraceSpansPage(
  traceId: string,
  options: { limit?: number; cursor?: number | null } = {},
): Promise<TraceSpansPage | null> {
  const db = getDb();
  const limit = options.limit ?? DEFAULT_TRACE_SPANS_PAGE_LIMIT;
  const cursor = options.cursor ?? null;

  const [trace] = await db.select().from(traces).where(eq(traces.traceId, traceId));
  if (!trace) return null;

  const whereClause =
    cursor != null ? and(eq(spans.traceId, traceId), gt(spans.seq, cursor)) : eq(spans.traceId, traceId);

  // Fetch one extra row past the page limit so we can tell whether more
  // pages remain without a separate COUNT query.
  const rows = await db.select().from(spans).where(whereClause).orderBy(spans.seq).limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageSpans = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? pageSpans[pageSpans.length - 1].seq : null;

  const traceStartNs =
    pageSpans.reduce<bigint | null>(
      (min, s) => (s.startNs != null && (min === null || s.startNs < min) ? s.startNs : min),
      null,
    ) ?? BigInt(0);

  return {
    traceId: trace.traceId,
    traceDurationMs: trace.durationMs ?? 0,
    traceStartNs,
    spans: pageSpans,
    nextCursor,
    totalSpanCount: trace.spanCount ?? pageSpans.length,
  };
}

// ─── Enriched trace row (with query-time lifecycleState) ─────────────────────

export type TraceRowWithLifecycle = TraceRow & {
  /** Query-time derived; undefined when outcome is set. */
  lifecycleState: LifecycleState | undefined;
};

function enrichTrace(trace: TraceRow): TraceRowWithLifecycle {
  return {
    ...trace,
    lifecycleState: deriveLifecycleState(
      trace.lastSpanAt ?? null,
      trace.outcome as Outcome,
    ),
  };
}

// ─── Project traces list ──────────────────────────────────────────────────────

export async function getProjectTraces(
  projectId: string,
  limit = 50,
  offset = 0,
): Promise<TraceRowWithLifecycle[]> {
  const db = getDb();

  const rows = await db
    .select()
    .from(traces)
    .where(eq(traces.projectId, projectId))
    .orderBy(desc(traces.startedAt))
    .limit(limit)
    .offset(offset);

  return rows.map(enrichTrace);
}

// ─── All traces list (global) ─────────────────────────────────────────────────

export async function getAllTraces(limit = 50): Promise<TraceRowWithLifecycle[]> {
  const db = getDb();

  const rows = await db
    .select()
    .from(traces)
    .orderBy(desc(traces.startedAt))
    .limit(limit);

  return rows.map(enrichTrace);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function formatDuration(ms: number | null): string {
  if (!ms) return "—";
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = (secs % 60).toFixed(0);
  return `${mins}m ${rem}s`;
}

export function formatCost(costUsd: number | null | undefined): string {
  // EC-10: distinguish "no data" (null/undefined) from "zero cost" (e.g. all
  // cache hits → real $0.00). The previous `if (!costUsd)` flattened both into
  // "—" because 0 is falsy in JS, contradicting the narrative format-cost.ts
  // helper and producing contradictory values for the same trace on the same page.
  if (costUsd == null) return "—";
  if (costUsd === 0) return "$0.00";
  if (costUsd < 0.01) return "<$0.01";
  return `$${costUsd.toFixed(2)}`;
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

// ─── Sessions + segments + traces tree query ──────────────────────────────────

/**
 * Returns sessions grouped with their segments and constituent traces in a
 * parent→child shape for the Traces tab hierarchy view.
 *
 * Strategy (matches existing dashboard query style):
 *   1. Fetch all sessionSegments (filtered by projectId if provided), ordered
 *      by segmentIdx within each session.
 *   2. Group into sessions in application code (same pattern as
 *      getSessionsWithSegments in queries-sessions.ts).
 *   3. Collect all unique traceIds from traceIdsCsv across every segment.
 *   4. Single bulk traces fetch via inArray, then join to segments in app code.
 *
 * Default limit=50, cap at 200. Outer order: latest session activity DESC.
 */
export async function getSessionsWithSegmentsAndTraces(
  options: { projectId?: string; limit?: number; offset?: number } = {},
): Promise<SessionWithSegmentsAndTraces[]> {
  const { projectId, limit: rawLimit = 50, offset = 0 } = options;
  const limit = Math.min(rawLimit, 200);

  const db = getDb();

  // Exclude obvious test fixtures that pollute the dev DB. These prefixes are
  // hard-coded in unit/integration/benchmark suites and the Hub-tree e2e cases.
  // Real project paths always start with /Users/, /home/, /workspace/, or
  // similar — never with /integ/, /test/, /bench/, /tree/.
  const TEST_FIXTURE_PREFIXES = ["/integ/", "/test/", "/bench/", "/tree/"];
  const excludeFixturesClause = sql`(${sessionSegments.projectId} IS NULL OR (${sql.join(
    TEST_FIXTURE_PREFIXES.map((p) => sql`${sessionSegments.projectId} NOT LIKE ${p + "%"}`),
    sql` AND `,
  )}))`;

  const whereClause = projectId
    ? eq(sessionSegments.projectId, projectId)
    : excludeFixturesClause;

  // 1. Fetch all segment rows, filtered to exclude test fixtures by default
  const segRows = await db
    .select()
    .from(sessionSegments)
    .where(whereClause)
    .orderBy(sessionSegments.segmentIdx);

  // NOTE: do NOT early-return on empty segRows — metric-only sessions
  // (observer-mode / no-toolkit baselines) are surfaced in step 5b below
  // and must run even when segRows is empty.

  // 2. Collect all unique traceIds from every segment's traceIdsCsv
  const allTraceIds: string[] = [];
  for (const seg of segRows) {
    for (const id of parseTraceIdsCsv(seg.traceIdsCsv)) {
      allTraceIds.push(id);
    }
  }
  // Deduplicate
  const uniqueTraceIds = [...new Set(allTraceIds)];

  // 3. Bulk-fetch trace rows for all segments in one query
  const traceRowMap = new Map<string, TraceRow>();
  if (uniqueTraceIds.length > 0) {
    const traceRows = await db
      .select({
        traceId: traces.traceId,
        tool: traces.tool,
        skillName: traces.skillName,
        outcome: traces.outcome,
        durationMs: traces.durationMs,
        spanCount: traces.spanCount,
        costUsd: traces.costUsd,
        startedAt: traces.startedAt,
        endedAt: traces.endedAt,
        lastSpanAt: traces.lastSpanAt,
      })
      .from(traces)
      .where(inArray(traces.traceId, uniqueTraceIds));

    for (const row of traceRows) {
      traceRowMap.set(row.traceId, row as unknown as TraceRow);
    }
  }

  // 3b. Re-price segment costs on read (exact model id, reprice-facts.ts); stored rows are not rewritten.
  const repricedSegCost = new Map<(typeof segRows)[number], number | null>();
  if (segRows.length > 0) {
    const repriced = await repricedSegmentCosts(db, segRows);
    segRows.forEach((seg, i) => repricedSegCost.set(seg, repriced[i]!));
  }

  // 4. Group segments by sessionId
  const bySession = new Map<string, typeof segRows>();
  for (const seg of segRows) {
    const arr = bySession.get(seg.sessionId) ?? [];
    arr.push(seg);
    bySession.set(seg.sessionId, arr);
  }

  // 5. Build session summaries
  const sessions: SessionWithSegmentsAndTraces[] = [];

  for (const [sessionId, segs] of bySession) {
    const sorted = [...segs].sort((a, b) => a.segmentIdx - b.segmentIdx);

    // Build SegmentWithTraces[]
    const segmentList: SegmentWithTraces[] = sorted.map((seg) => {
      const traceIds = parseTraceIdsCsv(seg.traceIdsCsv);

      const traceList: SegmentTraceSummary[] = traceIds.flatMap((tid) => {
        const t = traceRowMap.get(tid);
        if (!t) return [];
        return [{
          traceId: t.traceId,
          tool: t.tool ?? null,
          skillName: t.skillName ?? null,
          outcome: t.outcome ?? null,
          durationMs: t.durationMs ?? null,
          spanCount: t.spanCount ?? null,
          costUsd: t.costUsd ?? null,
          startedAt: (t.startedAt as Date | null)?.toISOString() ?? null,
          endedAt: (t.endedAt as Date | null)?.toISOString() ?? null,
        }];
      });

      return {
        segmentIdx: seg.segmentIdx,
        startedAt: (seg.startedAt as Date).toISOString(),
        endedAt: seg.endedAt ? (seg.endedAt as Date).toISOString() : null,
        boundaryReason: seg.boundaryReason as BoundaryReason,
        spanCount: seg.spanCount,
        durationMs: seg.durationMs ?? null,
        costUsd: repricedSegCost.has(seg) ? repricedSegCost.get(seg)! : (seg.costUsd ?? null),
        dominantSkill: seg.dominantSkill ?? null,
        segmentationSource: (seg.segmentationSource ?? "live") as SegmentationSource,
        manualOverride: seg.manualOverride === 1,
        traceIds,
        traces: traceList,
      };
    });

    // Derive session-level aggregates
    const hasOpenSegment = segmentList.some((s) => s.endedAt === null);
    const startedAt = segmentList[0].startedAt;
    const endedAt = hasOpenSegment
      ? null
      : segmentList.reduce((latest, s) =>
          s.endedAt && s.endedAt > latest ? s.endedAt : latest,
          segmentList[0].endedAt ?? segmentList[0].startedAt,
        );

    const allSessionTraceIds = segmentList.flatMap((s) => s.traceIds);
    const totalTraces = new Set(allSessionTraceIds).size;
    const totalSpans = segmentList.reduce((sum, s) => sum + s.spanCount, 0);
    const totalCostUsd = segmentList.some((s) => s.costUsd !== null)
      ? segmentList.reduce((sum, s) => sum + (s.costUsd ?? 0), 0)
      : null;
    const totalDurationMs = segmentList.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);

    // Most recent activity across all child traces. Used by session-tree-row
    // to decide isLive — without this, sessions whose hook never fired
    // session.end would render "Live" forever (segment stays open, endedAt
    // null) even after the user has clearly walked away.
    let maxLastSpanAtMs = 0;
    for (const tid of allSessionTraceIds) {
      const t = traceRowMap.get(tid);
      const ls = (t?.lastSpanAt as Date | null | undefined) ?? null;
      if (ls && ls.getTime() > maxLastSpanAtMs) maxLastSpanAtMs = ls.getTime();
    }
    const maxLastSpanAt = maxLastSpanAtMs > 0
      ? new Date(maxLastSpanAtMs).toISOString()
      : null;

    // Latest activity for outer sort: prefer closed endedAt, fall back to open segment's startedAt
    const latestActivity = hasOpenSegment
      ? Date.now()
      : new Date(endedAt ?? startedAt).getTime();

    // #97: detect orchestrate-sourced sessions so the Hub can render a chip.
    // We mark a session as orchestrate when ANY of its segments has source
    // 'orchestrate' (the bridge always writes a single segment per run, so
    // in practice any/every check is equivalent).
    const isOrchestrate = segmentList.some((s) => s.segmentationSource === "orchestrate");

    sessions.push({
      sessionId,
      projectId: sorted[0].projectId ?? null,
      projectName: null, // populated in batch below
      startedAt,
      endedAt,
      maxLastSpanAt,
      totalSegments: segmentList.length,
      totalTraces,
      totalSpans,
      totalCostUsd,
      totalDurationMs,
      segments: segmentList,
      isOrchestrate,
      runId: null, // populated below in a single batch lookup
      // Internal field for sort — removed before return
      _latestActivity: latestActivity,
    } as SessionWithSegmentsAndTraces & { _latestActivity: number });
  }

  // 5b. Surface metric-only sessions (no toolkit segmenter ran, but CC native
  // OTEL still emitted metrics with session_id_attr — e.g. observer-only mode
  // or no-toolkit baselines). Without this branch, those runs would be
  // invisible in the Hub until a user manually creates a marker.
  // Strategy: aggregate metrics by session_id_attr, skip ids already covered
  // by sessionSegments above, synthesize a single-segment session stub.
  const existingSessionIds = new Set(sessions.map((s) => s.sessionId));
  const metricSince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const metricRows = await db.execute<{
    session_id: string;
    project_name: string | null;
    project_cwd: string | null;
    cost_usd: number | null;
    started_at: Date | string | null;
    ended_at: Date | string | null;
    metric_count: number;
  }>(sql`
    SELECT
      session_id_attr                                       AS session_id,
      MAX(attributes->>'project.name')                      AS project_name,
      MAX(attributes->>'project.cwd')                       AS project_cwd,
      SUM(CASE WHEN metric_name = 'claude_code.cost.usage'
               THEN value_double END)                       AS cost_usd,
      MIN(ingested_at)                                      AS started_at,
      MAX(ingested_at)                                      AS ended_at,
      COUNT(*)::int                                         AS metric_count
    FROM metrics
    WHERE session_id_attr IS NOT NULL
      AND ingested_at >= ${metricSince}
      -- Only surface metric-only sessions that are attributable to a project
      -- or explicitly tagged. Otherwise unattributed CC chatter (e.g. random
      -- claude sessions with no project context) crowds out real toolkit
      -- sessions in the top-50 Hub window.
      AND (attributes ? 'project.name'
           OR attributes ? 'arth.experiment'
           OR attributes ? 'arth.observe_only')
    GROUP BY session_id_attr
    -- Skip ghost stubs from sessions that have only permission-grants/
    -- file-history-snapshots and no actual assistant turns (no cost recorded).
    -- These pollute the Hub with "0 spans, — duration, — cost" rows.
    HAVING SUM(CASE WHEN metric_name = 'claude_code.cost.usage'
                    THEN value_double ELSE 0 END) > 0
  `);

  for (const r of metricRows) {
    if (existingSessionIds.has(r.session_id)) continue;
    if (projectId && r.project_name !== projectId && r.project_cwd !== projectId) {
      // projectId filter is by name/cwd here (metric-only has no DB project FK)
      continue;
    }
    const startedISO = r.started_at instanceof Date
      ? r.started_at.toISOString()
      : String(r.started_at ?? new Date().toISOString());
    const endedISO = r.ended_at instanceof Date
      ? r.ended_at.toISOString()
      : String(r.ended_at ?? startedISO);
    const startedMs = new Date(startedISO).getTime();
    const endedMs = new Date(endedISO).getTime();
    const durationMs = Math.max(0, endedMs - startedMs);

    const synthSegment: SegmentWithTraces = {
      segmentIdx: 0,
      startedAt: startedISO,
      endedAt: endedISO,
      boundaryReason: "session_start",
      spanCount: 0,
      durationMs,
      costUsd: r.cost_usd ?? null,
      dominantSkill: null,
      segmentationSource: "backfill",
      manualOverride: false,
      traceIds: [],
      traces: [],
    };

    sessions.push({
      sessionId: r.session_id,
      projectId: null,
      projectName: r.project_name ?? r.project_cwd ?? null,
      startedAt: startedISO,
      endedAt: endedISO,
      maxLastSpanAt: endedISO,
      totalSegments: 1,
      totalTraces: 0,
      totalSpans: 0,
      totalCostUsd: r.cost_usd ?? null,
      totalDurationMs: durationMs,
      segments: [synthSegment],
      isOrchestrate: false,
      runId: null,
      _latestActivity: endedMs,
    } as SessionWithSegmentsAndTraces & { _latestActivity: number });
  }

  // 6. Sort by latest activity DESC, then paginate
  (sessions as Array<SessionWithSegmentsAndTraces & { _latestActivity?: number }>)
    .sort((a, b) => (b._latestActivity ?? 0) - (a._latestActivity ?? 0));

  // Remove the internal sort field
  for (const s of sessions as Array<SessionWithSegmentsAndTraces & { _latestActivity?: number }>) {
    delete s._latestActivity;
  }

  const paginated = sessions.slice(offset, offset + limit);

  // #296: the Hub cost is the session headline's number — the rate-card list
  // price of the session's turn_facts (one row per message, the same pricing as
  // the Turns timeline), not the legacy span/native-metric sum. Sessions with no
  // turn_facts (non-Claude tools) keep the segment cost.
  if (paginated.length > 0) {
    try {
      const facts = await loadTurnFactsForSessions(db, paginated.map((s) => s.sessionId));
      for (const s of paginated) {
        const turns = facts.get(s.sessionId);
        if (!turns || turns.length === 0) continue;
        applyListPrice(s, turns.map((t) => ({ tsFirst: t.tsFirst, usd: turnUsd(priceExtractedTurn(t).cost) })), listPriceUsd(turns));
      }
    } catch (err) {
      // Keep the stored cost rather than fail the Hub; log so it is visible.
      console.error("[hub] list-price lookup failed", err);
    }
  }

  // #97: batch-lookup run_id for orchestrate-sourced sessions in one query.
  // sessions_v1.run_id was populated by the runner's stamp helper (#80).
  // Skip entirely when the orchestrate UI flag is off — even if synthesized
  // rows somehow land in session_segments, we don't surface them anywhere.
  const orchestrateOn = orchestrateUiEnabled();
  const orchestrateSessionIds = orchestrateOn
    ? paginated.filter((s) => s.isOrchestrate).map((s) => s.sessionId)
    : [];
  if (orchestrateSessionIds.length > 0) {
    const runRows = await db.execute<{ id: string; run_id: string | null }>(
      sql`SELECT id, run_id FROM sessions_v1 WHERE id IN (${sql.join(
        orchestrateSessionIds.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    );
    const runIdBySession = new Map(
      runRows.filter((r) => r.run_id != null).map((r) => [r.id, r.run_id as string]),
    );
    for (const s of paginated) {
      if (s.isOrchestrate) {
        s.runId = runIdBySession.get(s.sessionId) ?? null;
      }
    }
  }

  // Batch-lookup customer-friendly project names from `projects` table so the
  // Hub shows "acme-app" instead of "proj_obs_29cd4e3ec649" — or the full
  // cwd path like "/home/dev/arth" — or no project_id at all.
  //
  // Three sources of project info for a session row:
  //   1. session_segments.project_id — full cwd path (toolkit OTLP normalizer)
  //      or basename (orchestrate runner) or proj_obs_hash (dashboard lazy)
  //      or empty/null (older sessions where projectId never got set)
  //   2. sessions_v1.project_id — basename (PR #111 watcher fix + #97 runner)
  //   3. None — session falls back to "#<short-id>" rendering
  //
  // Strategy: pull project_id from BOTH session_segments (already in s.projectId)
  // AND sessions_v1 (batch lookup below). Take whichever resolves first via
  // projects.id or projects.path. This makes the Hub render correct names
  // regardless of which path created the session.
  const sessionIds = paginated.map((s) => s.sessionId).filter((id): id is string => !!id);
  const sessionsV1ProjectById = new Map<string, string>();
  if (sessionIds.length > 0) {
    const v1Rows = await db.execute<{ id: string; project_id: string }>(sql`
      SELECT id, project_id FROM sessions_v1 WHERE id IN (${sql.join(
        sessionIds.map((id) => sql`${id}`),
        sql`, `,
      )})
    `);
    for (const r of v1Rows as unknown as Array<{ id: string; project_id: string }>) {
      if (r.project_id) sessionsV1ProjectById.set(r.id, r.project_id);
    }
  }

  // Union all candidate project_ids across both sources
  const uniqueProjectIds = [
    ...new Set([
      ...paginated.map((s) => s.projectId).filter((id): id is string => !!id),
      ...Array.from(sessionsV1ProjectById.values()),
    ]),
  ];
  if (uniqueProjectIds.length > 0) {
    const projectRows = await db
      .select({ id: projects.id, name: projects.name, path: projects.path })
      .from(projects)
      .where(
        or(
          inArray(projects.id, uniqueProjectIds),
          inArray(projects.path, uniqueProjectIds),
        ),
      );
    const nameByKey = new Map<string, string>();
    for (const r of projectRows) {
      if (r.id) nameByKey.set(r.id, r.name);
      if (r.path) nameByKey.set(r.path, r.name);
    }
    for (const s of paginated) {
      // Resolve in order: segments.projectId → sessions_v1.project_id
      const candidates = [s.projectId, sessionsV1ProjectById.get(s.sessionId)].filter(
        (id): id is string => !!id,
      );
      for (const c of candidates) {
        const name = nameByKey.get(c);
        if (name) {
          s.projectName = name;
          break;
        }
      }
    }
  }

  return paginated;
}

// ─── Trace segment context (for breadcrumb on detail page) ───────────────────

/**
 * Minimal context for showing a segment breadcrumb above the trace waterfall.
 * Returns null when the trace has no segment row (segments not yet populated).
 */
export interface TraceSegmentContext {
  sessionId: string;
  segmentIdx: number;
  totalSegments: number;
  boundaryReason: BoundaryReason;
  /** segmentIdx of the previous segment in the same session, or null */
  prevSegmentIdx: number | null;
  /** segmentIdx of the next segment in the same session, or null */
  nextSegmentIdx: number | null;
  /** traceId of the last trace in prev segment, for navigation */
  prevTraceId: string | null;
  /** traceId of the first trace in next segment, for navigation */
  nextTraceId: string | null;
}

export async function getTraceSegmentContext(
  traceId: string,
): Promise<TraceSegmentContext | null> {
  const db = getDb();

  // Find the segment that contains this traceId. traceIdsCsv is a
  // comma-separated list of traceIds so we use a LIKE match; this is a
  // small table (hundreds of rows, not millions) so the scan is fine.
  const allSegs = await db
    .select({
      id: sessionSegments.id,
      sessionId: sessionSegments.sessionId,
      segmentIdx: sessionSegments.segmentIdx,
      boundaryReason: sessionSegments.boundaryReason,
      traceIdsCsv: sessionSegments.traceIdsCsv,
    })
    .from(sessionSegments)
    .where(
      sql`${sessionSegments.traceIdsCsv} LIKE ${"%" + traceId + "%"}`,
    );

  // Exact match: the traceId must be a complete element (not a substring of
  // another id). Filter in app code after the cheap LIKE pre-filter.
  const ownerSeg = allSegs.find((seg) => {
    return parseTraceIdsCsv(seg.traceIdsCsv).includes(traceId);
  });

  if (!ownerSeg) return null;

  // Fetch all segments for the same session to compute neighbours and total.
  const sessionSegs = await db
    .select({
      segmentIdx: sessionSegments.segmentIdx,
      traceIdsCsv: sessionSegments.traceIdsCsv,
    })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, ownerSeg.sessionId))
    .orderBy(sessionSegments.segmentIdx);

  const totalSegments = sessionSegs.length;
  const myPos = sessionSegs.findIndex((s) => s.segmentIdx === ownerSeg.segmentIdx);

  const prevSeg = myPos > 0 ? sessionSegs[myPos - 1] : null;
  const nextSeg = myPos < sessionSegs.length - 1 ? sessionSegs[myPos + 1] : null;

  function lastTraceId(csv: string | null): string | null {
    const ids = parseTraceIdsCsv(csv);
    return ids[ids.length - 1] ?? null;
  }
  function firstTraceId(csv: string | null): string | null {
    const ids = parseTraceIdsCsv(csv);
    return ids[0] ?? null;
  }

  return {
    sessionId: ownerSeg.sessionId,
    segmentIdx: ownerSeg.segmentIdx,
    totalSegments,
    boundaryReason: ownerSeg.boundaryReason as BoundaryReason,
    prevSegmentIdx: prevSeg?.segmentIdx ?? null,
    nextSegmentIdx: nextSeg?.segmentIdx ?? null,
    prevTraceId: prevSeg ? lastTraceId(prevSeg.traceIdsCsv ?? null) : null,
    nextTraceId: nextSeg ? firstTraceId(nextSeg.traceIdsCsv ?? null) : null,
  };
}

// ─── Cost endpoint ────────────────────────────────────────────────────────────

/**
 * Shape returned by GET /api/traces/:traceId/cost.
 * Bigint fields are serialized as strings by the engine's JSON serializer.
 */
export interface TraceCost {
  traceId: string;
  costUsd: number | null;
  costSource: string | null;
  model: string | null;
  /** bigint serialized as string in JSON */
  inputTokens: string | null;
  /** bigint serialized as string in JSON */
  outputTokens: string | null;
  /** bigint serialized as string in JSON */
  cacheReadTokens: string | null;
  /** bigint serialized as string in JSON */
  cacheWriteTokens: string | null;
  perModel: Array<{ model: string; costUsd: number; datapointCount: number }>;
  datapoints: Array<{ timeUnixNano: string; valueDouble: number; model: string | null }>;
}

const ENGINE_URL =
  process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:4319";

/** Zero-shape returned when no metrics have been correlated for a trace. */
function zeroCost(traceId: string): TraceCost {
  return {
    traceId,
    costUsd: null,
    costSource: null,
    model: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    perModel: [],
    datapoints: [],
  };
}

/**
 * Fetch cost details for a single trace from the engine's cost endpoint.
 *
 * Returns the zero-shape (costUsd: null) for:
 *   - 404 responses (defensive — backend contract says it won't 404, but guard anyway)
 *   - Any network / parse error
 *
 * Server-side only — called from page.tsx server components.
 */
export async function getTraceCost(traceId: string): Promise<TraceCost> {
  try {
    const res = await fetch(`${ENGINE_URL}/api/traces/${encodeURIComponent(traceId)}/cost`, {
      // No-store so SSR pages always fetch fresh cost on each render
      cache: "no-store",
      headers: engineAuthHeaders(),
    });
    if (res.status === 404) return zeroCost(traceId);
    if (!res.ok) return zeroCost(traceId);
    return res.json() as Promise<TraceCost>;
  } catch {
    return zeroCost(traceId);
  }
}

// ─── Hub list price (#296) ────────────────────────────────────────────────────

function turnUsd(cost: { kind: string; usd?: number }): number | null {
  if (cost.kind === "usd") return cost.usd ?? null;
  if (cost.kind === "local0") return 0;
  return null;
}

/**
 * Put a session's rate-card cost on its Hub row: each turn's price lands on the
 * segment it started in (turns before the first segment start count to the
 * first segment), and the session total is `totalUsd` (the headline number).
 * A segment with no turns is $0; one whose turns are all unpriced is null.
 */
export function applyListPrice(
  session: SessionWithSegmentsAndTraces,
  turns: ReadonlyArray<{ tsFirst: string; usd: number | null }>,
  totalUsd: number | null,
): void {
  const segs = session.segments;
  if (segs.length === 0 || turns.length === 0) return;
  const start = segs.map((seg) => new Date(seg.startedAt).getTime());
  const usd: Array<number | null> = segs.map(() => 0);
  const seen = segs.map(() => 0);
  const priced = segs.map(() => 0);
  for (const t of turns) {
    const ts = new Date(t.tsFirst).getTime();
    let idx = 0;
    for (let i = 0; i < segs.length; i++) if (start[i]! <= ts) idx = i;
    seen[idx]! += 1;
    if (t.usd !== null) {
      usd[idx] = (usd[idx] ?? 0) + t.usd;
      priced[idx]! += 1;
    }
  }
  segs.forEach((seg, i) => {
    seg.costUsd = seen[i]! > 0 && priced[i] === 0 ? null : usd[i]!;
  });
  session.totalCostUsd = totalUsd;
}
