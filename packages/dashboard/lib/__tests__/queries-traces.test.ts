/**
 * Tests for getTraceSpansPage() (issue #253).
 *
 * getTraceWithSpans() loads every span for a trace unconditionally — fine for
 * small traces, but a 1,900+ span live session pays for the full scan on
 * every load. getTraceSpansPage() is the additive, paginated read path used
 * by the interactive waterfall (Trace tab / /api/traces/:id).
 *
 * Pure unit tests against a mocked DB — no live Postgres required. Follows
 * the fluent-builder mock pattern established in queries-agent-dag-cap.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mock DB ───────────────────────────────────────────────────────────────

/** Fluent builder shim that returns itself until the terminal await. */
function makeBuilder(result: unknown[]) {
  const b: Record<string, unknown> = {};
  b.select = vi.fn().mockReturnValue(b);
  b.from = vi.fn().mockReturnValue(b);
  b.where = vi.fn().mockReturnValue(b);
  b.orderBy = vi.fn().mockReturnValue(b);
  b.limit = vi.fn().mockReturnValue(b);
  b.then = (resolve: (v: unknown) => void) => Promise.resolve(result).then(resolve);
  return b;
}

let dbCallIndex = 0;
let dbResponses: unknown[][] = [];

function mockDb() {
  return {
    select: () => {
      const resp = dbResponses[dbCallIndex++] ?? [];
      return makeBuilder(resp);
    },
  };
}

vi.mock("../db", () => ({
  getDb: () => mockDb(),
}));

vi.mock("../traces-schema", () => ({
  traces: {
    traceId: "t.trace_id",
    durationMs: "t.duration_ms",
    spanCount: "t.span_count",
  },
  spans: {
    spanId: "s.span_id",
    traceId: "s.trace_id",
    seq: "s.seq",
    startNs: "s.start_ns",
  },
  sessionSegments: {
    sessionId: "ss.session_id",
    traceIdsCsv: "ss.trace_ids_csv",
  },
}));

vi.mock("../trace-ids", () => ({
  parseTraceIdsCsv: (csv: string | null) => (csv ? csv.split(",").map((s) => s.trim()).filter(Boolean) : []),
}));

vi.mock("../engine-auth", () => ({
  engineAuthHeaders: () => ({}),
}));

vi.mock("../orchestrate-flag", () => ({
  orchestrateUiEnabled: () => false,
}));

vi.mock("@arth/engine", () => ({
  projects: { id: "p.id", name: "p.name", path: "p.path" },
}));

// ─── Import after mocks ───────────────────────────────────────────────────

const { getTraceSpansPage, DEFAULT_TRACE_SPANS_PAGE_LIMIT } = await import("../queries-traces");

// ─── Test helpers ───────────────────────────────────────────────────────────

function makeSpan(seq: number, startNs: bigint) {
  return { spanId: `span-${seq}`, traceId: "trace-1", seq, startNs, durationMs: 10 };
}

beforeEach(() => {
  dbCallIndex = 0;
  dbResponses = [];
  vi.clearAllMocks();
});

// ─── getTraceSpansPage ────────────────────────────────────────────────────

describe("getTraceSpansPage", () => {
  it("returns null when the trace doesn't exist", async () => {
    dbResponses = [[]]; // trace lookup → empty
    const page = await getTraceSpansPage("missing-trace");
    expect(page).toBeNull();
  });

  it("returns a bounded page with nextCursor when more spans remain", async () => {
    const trace = { traceId: "trace-1", durationMs: 5000, spanCount: 1900 };
    // Query fetches limit+1 rows to detect "more" — simulate limit=3 → 4 rows back.
    const spanRows = [1, 2, 3, 4].map((seq) => makeSpan(seq, BigInt(seq * 1_000_000)));
    dbResponses = [[trace], spanRows];

    const page = await getTraceSpansPage("trace-1", { limit: 3 });

    expect(page).not.toBeNull();
    expect(page!.spans).toHaveLength(3);
    expect(page!.spans.map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(page!.nextCursor).toBe(3);
    expect(page!.totalSpanCount).toBe(1900);
  });

  it("returns nextCursor: null on the last page", async () => {
    const trace = { traceId: "trace-1", durationMs: 5000, spanCount: 2 };
    const spanRows = [1, 2].map((seq) => makeSpan(seq, BigInt(seq * 1_000_000)));
    dbResponses = [[trace], spanRows];

    const page = await getTraceSpansPage("trace-1", { limit: 200 });

    expect(page!.spans).toHaveLength(2);
    expect(page!.nextCursor).toBeNull();
  });

  it("defaults limit to DEFAULT_TRACE_SPANS_PAGE_LIMIT (200) when not specified", async () => {
    const trace = { traceId: "trace-1", durationMs: 5000, spanCount: 5 };
    const spanRows = [1, 2, 3, 4, 5].map((seq) => makeSpan(seq, BigInt(seq * 1_000_000)));
    dbResponses = [[trace], spanRows];

    const page = await getTraceSpansPage("trace-1");

    expect(DEFAULT_TRACE_SPANS_PAGE_LIMIT).toBe(200);
    expect(page!.spans).toHaveLength(5);
    expect(page!.nextCursor).toBeNull();
  });

  it("computes traceStartNs as the min startNs among the page's spans", async () => {
    const trace = { traceId: "trace-1", durationMs: 5000, spanCount: 3 };
    // Out-of-order startNs on purpose — min must still win.
    const spanRows = [
      { spanId: "a", traceId: "trace-1", seq: 1, startNs: BigInt(5_000_000) },
      { spanId: "b", traceId: "trace-1", seq: 2, startNs: BigInt(1_000_000) },
      { spanId: "c", traceId: "trace-1", seq: 3, startNs: BigInt(9_000_000) },
    ];
    dbResponses = [[trace], spanRows];

    const page = await getTraceSpansPage("trace-1", { limit: 200 });

    expect(page!.traceStartNs).toBe(BigInt(1_000_000));
  });

  it("falls back to pageSpans.length for totalSpanCount when trace.spanCount is null", async () => {
    const trace = { traceId: "trace-1", durationMs: 5000, spanCount: null };
    const spanRows = [makeSpan(1, BigInt(1_000_000))];
    dbResponses = [[trace], spanRows];

    const page = await getTraceSpansPage("trace-1", { limit: 200 });

    expect(page!.totalSpanCount).toBe(1);
  });

  it("uses the cursor to page forward (gt seq)", async () => {
    // Simulate page 2: cursor=3, limit=2 → 3 rows back (seq 4,5,6) to detect "more".
    const trace = { traceId: "trace-1", durationMs: 5000, spanCount: 6 };
    const spanRows = [4, 5, 6].map((seq) => makeSpan(seq, BigInt(seq * 1_000_000)));
    dbResponses = [[trace], spanRows];

    const page = await getTraceSpansPage("trace-1", { limit: 2, cursor: 3 });

    expect(page!.spans.map((s) => s.seq)).toEqual([4, 5]);
    expect(page!.nextCursor).toBe(5);
  });
});
