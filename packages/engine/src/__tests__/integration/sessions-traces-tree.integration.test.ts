/**
 * Integration tests for GET /api/sessions-traces-tree.
 *
 * Requires a live PostgreSQL on localhost:5433 (docker compose up -d from arth/).
 *
 * Coverage:
 *   TC-1: empty DB (no matching sessions) → { sessions: [] }
 *   TC-2: single session with multiple segments, multi-trace segment — correct
 *         parent→child tree shape, traceIds expanded, trace summaries populated
 *   TC-3: open segment (endedAt IS NULL) → session.endedAt is null
 *   TC-4: segment with two traceIds in traceIdsCsv → both traces appear in segment.traces
 */

import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import { app } from "../../server.js";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import { getTestDbUrl } from "../test-db-url.js";

const TEST_URL = getTestDbUrl();

const RUN_ID = Date.now();

let client: postgres.Sql;
let db: EngineDb;

beforeAll(() => {
  client = postgres(TEST_URL);
  db = drizzle(client, { schema });
});

afterAll(async () => {
  await client.end();
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function cleanupSession(sessionId: string): Promise<void> {
  await client`DELETE FROM session_segments WHERE session_id = ${sessionId}`;
  await client`DELETE FROM spans WHERE trace_id IN (SELECT trace_id FROM traces WHERE session_id = ${sessionId})`;
  await client`DELETE FROM traces WHERE session_id = ${sessionId}`;
}

function makeOtlpSpan(opts: {
  traceId: string;
  spanId: string;
  sessionId: string;
  projectId?: string;
  startNs: number;
  endNs: number;
  name?: string;
  skill?: string;
}) {
  return {
    traceId: opts.traceId,
    spanId: opts.spanId,
    name: opts.name ?? "tool.use",
    startTimeUnixNano: String(opts.startNs),
    endTimeUnixNano: String(opts.endNs),
    attributes: [
      { key: "event.type", value: { stringValue: "tool_use" } },
      ...(opts.skill ? [{ key: "skill.name", value: { stringValue: opts.skill } }] : []),
    ],
    status: { code: 1 },
  };
}

function makeOtlpPayload(opts: {
  sessionId: string;
  projectId?: string;
  spans: ReturnType<typeof makeOtlpSpan>[];
}) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-tree-test" } },
            { key: "session.id", value: { stringValue: opts.sessionId } },
            { key: "project.cwd", value: { stringValue: opts.projectId ?? "/tree/test" } },
          ],
        },
        scopeSpans: [{ spans: opts.spans }],
      },
    ],
  };
}

async function ingest(payload: object): Promise<void> {
  const res = await app.request("/v1/traces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.status !== 202) {
    const body = await res.text();
    throw new Error(`ingest failed ${res.status}: ${body}`);
  }
}

type TreeSession = {
  sessionId: string;
  projectId: string | null;
  startedAt: string;
  endedAt: string | null;
  totalSegments: number;
  totalTraces: number;
  totalSpans: number;
  totalCostUsd: number | null;
  totalDurationMs: number;
  segments: Array<{
    segmentIdx: number;
    startedAt: string;
    endedAt: string | null;
    boundaryReason: string;
    spanCount: number;
    traceIds: string[];
    traces: Array<{
      traceId: string;
      tool: string | null;
      skillName: string | null;
    }>;
  }>;
};

// ─── TC-1: empty DB (no matching sessions) ────────────────────────────────────

describe("TC-1: empty project filter → empty sessions array", () => {
  it("returns { sessions: [] } for a project with no data", async () => {
    const res = await app.request(
      `/api/sessions-traces-tree?project=no-such-project-${RUN_ID}`,
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: TreeSession[] };
    expect(body).toHaveProperty("sessions");
    expect(body.sessions).toHaveLength(0);
  });
});

// ─── TC-2: single session with two segments, multi-trace ─────────────────────

describe("TC-2: single session with two segments and multiple traces", () => {
  const sessionId = `tree-tc2-${RUN_ID}`;
  // post-PR #115: project_id is the basename (last path segment), so use a
  // bare slug here. The OTLP normalizer would otherwise strip "/tree/tc2/"
  // off the front and the query filter wouldn't match the inserted value.
  const projectId = `tree-tc2-${RUN_ID}`;
  const now = Date.now();
  const baseNs = now * 1_000_000;
  const thirtyMinNs = 30 * 60 * 1000 * 1_000_000;

  const traceId1 = `tree-tc2-t1-${RUN_ID}`;
  const traceId2 = `tree-tc2-t2-${RUN_ID}`;

  beforeEach(async () => {
    await cleanupSession(sessionId);
  });

  it("returns correct parent→child tree with traceIds expanded and trace summaries", async () => {
    // Ingest trace1 (segment 0 time window)
    await ingest(makeOtlpPayload({
      sessionId,
      projectId,
      spans: [
        makeOtlpSpan({
          traceId: traceId1,
          spanId: `tree-tc2-s1-${RUN_ID}`,
          sessionId,
          projectId,
          startNs: baseNs,
          endNs: baseNs + 1_000_000,
        }),
      ],
    }));

    // Ingest trace2 (>30min gap → new segment)
    await ingest(makeOtlpPayload({
      sessionId,
      projectId,
      spans: [
        makeOtlpSpan({
          traceId: traceId2,
          spanId: `tree-tc2-s2-${RUN_ID}`,
          sessionId,
          projectId,
          startNs: baseNs + thirtyMinNs,
          endNs: baseNs + thirtyMinNs + 1_000_000,
        }),
      ],
    }));

    const res = await app.request(`/api/sessions-traces-tree?project=${encodeURIComponent(projectId)}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: TreeSession[] };
    expect(body.sessions).toHaveLength(1);

    const session = body.sessions[0];
    expect(session.sessionId).toBe(sessionId);
    expect(session.projectId).toBe(projectId);
    expect(session.totalSegments).toBe(2);
    expect(session.segments).toHaveLength(2);

    // Segments ordered by segmentIdx ASC
    expect(session.segments[0].segmentIdx).toBe(0);
    expect(session.segments[1].segmentIdx).toBe(1);

    // Each segment should reference its trace
    const seg0TraceIds = session.segments[0].traceIds;
    const seg1TraceIds = session.segments[1].traceIds;
    expect(seg0TraceIds).toContain(traceId1);
    expect(seg1TraceIds).toContain(traceId2);

    // Trace summaries should be populated for segments with known traceIds
    expect(session.segments[0].traces.length).toBeGreaterThanOrEqual(1);
    const seg0Trace = session.segments[0].traces.find((t) => t.traceId === traceId1);
    expect(seg0Trace).toBeDefined();

    // totalTraces counts unique traces across all segments
    expect(session.totalTraces).toBeGreaterThanOrEqual(2);
  });
});

// ─── TC-3: open segment → session.endedAt is null ────────────────────────────

describe("TC-3: open segment → session.endedAt is null", () => {
  const sessionId = `tree-tc3-${RUN_ID}`;
  const projectId = `tree-tc3-${RUN_ID}`;  // basename-style; see TC-2 note
  const now = Date.now();
  const baseNs = now * 1_000_000;

  const traceId = `tree-tc3-t1-${RUN_ID}`;

  beforeEach(async () => {
    await cleanupSession(sessionId);
  });

  it("session.endedAt is null when any segment is still open", async () => {
    // Ingest a single trace — this creates one open segment
    await ingest(makeOtlpPayload({
      sessionId,
      projectId,
      spans: [
        makeOtlpSpan({
          traceId,
          spanId: `tree-tc3-s1-${RUN_ID}`,
          sessionId,
          projectId,
          startNs: baseNs,
          endNs: baseNs + 1_000_000,
        }),
      ],
    }));

    const res = await app.request(`/api/sessions-traces-tree?project=${encodeURIComponent(projectId)}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: TreeSession[] };
    expect(body.sessions).toHaveLength(1);

    const session = body.sessions[0];
    // The segment should still be open (endedAt IS NULL) since we just ingested
    const hasOpenSeg = session.segments.some((s) => s.endedAt === null);
    expect(hasOpenSeg).toBe(true);
    // Parent session.endedAt must be null when any child segment is open
    expect(session.endedAt).toBeNull();
  });
});

// ─── TC-4: segment with two traceIds → both appear in segment.traces ─────────

describe("TC-4: segment traceIdsCsv with two trace_ids → both traces in traces[]", () => {
  const sessionId = `tree-tc4-${RUN_ID}`;
  const projectId = `tree-tc4-${RUN_ID}`;  // basename-style; see TC-2 note
  const now = Date.now();
  const baseNs = now * 1_000_000;

  const traceId1 = `tree-tc4-t1-${RUN_ID}`;
  const traceId2 = `tree-tc4-t2-${RUN_ID}`;

  beforeEach(async () => {
    await cleanupSession(sessionId);
  });

  it("two traces in the same segment (close time window) appear in traces[]", async () => {
    // Ingest two traces within the same idle window (<12min apart) → same segment
    await ingest(makeOtlpPayload({
      sessionId,
      projectId,
      spans: [
        makeOtlpSpan({
          traceId: traceId1,
          spanId: `tree-tc4-s1-${RUN_ID}`,
          sessionId,
          projectId,
          startNs: baseNs,
          endNs: baseNs + 1_000_000,
        }),
      ],
    }));

    // 60 seconds later — same idle window, same segment
    const sixtySecNs = 60 * 1000 * 1_000_000;
    await ingest(makeOtlpPayload({
      sessionId,
      projectId,
      spans: [
        makeOtlpSpan({
          traceId: traceId2,
          spanId: `tree-tc4-s2-${RUN_ID}`,
          sessionId,
          projectId,
          startNs: baseNs + sixtySecNs,
          endNs: baseNs + sixtySecNs + 1_000_000,
        }),
      ],
    }));

    const res = await app.request(`/api/sessions-traces-tree?project=${encodeURIComponent(projectId)}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: TreeSession[] };
    expect(body.sessions).toHaveLength(1);

    const session = body.sessions[0];
    // Both traces should share the same (only) segment
    expect(session.segments).toHaveLength(1);

    const seg = session.segments[0];
    expect(seg.traceIds).toContain(traceId1);
    expect(seg.traceIds).toContain(traceId2);

    // Both trace summaries should be present
    const traceIdsInSeg = seg.traces.map((t) => t.traceId);
    expect(traceIdsInSeg).toContain(traceId1);
    expect(traceIdsInSeg).toContain(traceId2);
  });
});
