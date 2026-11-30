/**
 * Tests for correlate-cost.ts
 *
 * Requires a live PostgreSQL on localhost:5433 (docker compose up -d from arth/).
 *
 * Coverage:
 *   - Fast-path: dp.traceIdAttr present → UPDATE by trace_id attribute
 *   - Fallback: time-window bigint subquery against spans.start_ns / end_ns
 *   - REGRESSION (PR #45 lesson): metric at start_ns - 1n does NOT correlate;
 *     metric at start_ns DOES correlate
 *   - Idempotency: re-correlating the same dp doesn't double-count cost_usd
 *   - Model COALESCE: doesn't overwrite existing non-null model on trace
 *   - Non-cost metrics are skipped (no trace update)
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { correlateCostToTraces } from "../ingestion/correlate-cost.js";
import type { NormalizedMetricDP } from "../ingestion/otlp-metrics-normalize.js";
import { getTestDbUrl } from "./test-db-url.js";

const TEST_URL = getTestDbUrl();
const RUN_ID = Date.now();

let client: postgres.Sql;
let db: EngineDb;

// ─── Setup / Teardown ─────────────────────────────────────────────────────────

beforeAll(() => {
  client = postgres(TEST_URL);
  db = drizzle(client, { schema });
});

afterAll(async () => {
  await client.end();
});

/** Clean up traces/spans by prefix to avoid cross-test contamination. */
async function cleanup(traceId: string): Promise<void> {
  await client`DELETE FROM metrics WHERE trace_id_attr = ${traceId}`;
  await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
  await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
}

// ─── Fixture helpers ──────────────────────────────────────────────────────────

async function insertTrace(traceId: string, opts: { model?: string; costUsd?: number } = {}): Promise<void> {
  await db.insert(schema.traces).values({
    traceId,
    sessionId: `sess-corr-${RUN_ID}`,
    projectId: "/test",
    tool: "claude-code",
    costUsd: opts.costUsd ?? null,
    model: opts.model ?? null,
  }).onConflictDoUpdate({
    target: schema.traces.traceId,
    set: { model: opts.model ?? null, costUsd: opts.costUsd ?? null },
  });
}

async function insertSpan(opts: {
  traceId: string;
  spanId: string;
  startNs: bigint;
  endNs: bigint;
}): Promise<void> {
  await db.insert(schema.spans).values({
    spanId: opts.spanId,
    traceId: opts.traceId,
    name: "test.span",
    startNs: opts.startNs,
    endNs: opts.endNs,
    durationMs: Number((opts.endNs - opts.startNs) / 1_000_000n),
  }).onConflictDoNothing();
}

function makeCostDP(opts: {
  traceIdAttr?: string | null;
  timeUnixNano: bigint;
  valueDouble: number;
  model?: string | null;
}): NormalizedMetricDP {
  return {
    metricName: "claude_code.cost.usage",
    unit: "USD",
    valueDouble: opts.valueDouble,
    valueInt: null,
    timeUnixNano: opts.timeUnixNano,
    startTimeUnixNano: null,
    serviceName: "claude-code",
    traceIdAttr: opts.traceIdAttr ?? null,
    sessionIdAttr: null,
    model: opts.model ?? null,
    attributes: {},
    attributesHash: "testhash",
  };
}

// ─── Fast-path tests ──────────────────────────────────────────────────────────

describe("correlateCostToTraces — fast path (traceIdAttr present)", () => {
  const traceId = `trace-fast-${RUN_ID}`;

  beforeEach(async () => {
    await cleanup(traceId);
    await insertTrace(traceId);
  });

  afterAll(async () => {
    await cleanup(traceId);
  });

  it("updates cost_usd for the matching trace", async () => {
    const dp = makeCostDP({ traceIdAttr: traceId, timeUnixNano: 1780000000000000100n, valueDouble: 0.0042 });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd, costSource: schema.traces.costSource })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(row.costUsd).toBeCloseTo(0.0042, 6);
    expect(row.costSource).toBe("native_exact");
  });

  it("accumulates cost_usd additively (COALESCE add, not replace)", async () => {
    const dp1 = makeCostDP({ traceIdAttr: traceId, timeUnixNano: 1780000000000000101n, valueDouble: 0.01 });
    const dp2 = makeCostDP({ traceIdAttr: traceId, timeUnixNano: 1780000000000000102n, valueDouble: 0.02 });

    await correlateCostToTraces(db, [dp1, dp2]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(row.costUsd).toBeCloseTo(0.03, 6);
  });

  it("CAP P3.3: does NOT set traces.model (model now in turn_cost_facts, not collapsed here)", async () => {
    // Pre-CAP: traces.model was set by COALESCE(model, dp.model).
    // Post-CAP: per-turn model lives in turn_cost_facts.model (classify-owner.ts).
    // traces.model remains NULL unless set by the schema default or another path.
    const dp = makeCostDP({ traceIdAttr: traceId, timeUnixNano: 1780000000000000103n, valueDouble: 0.01, model: "claude-opus-4-5" });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ model: schema.traces.model, costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    // cost_usd still updated (native reference total preserved)
    expect(row.costUsd).toBeCloseTo(0.01, 6);
    // model is NOT updated by correlateCostToTraces post-CAP
    expect(row.model).toBeNull();
  });

  it("does NOT overwrite existing model (COALESCE)", async () => {
    await cleanup(traceId);
    await insertTrace(traceId, { model: "claude-sonnet-existing" });

    const dp = makeCostDP({ traceIdAttr: traceId, timeUnixNano: 1780000000000000104n, valueDouble: 0.01, model: "claude-opus-new" });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ model: schema.traces.model })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(row.model).toBe("claude-sonnet-existing");
  });

  it("skips non-cost metrics (no trace update)", async () => {
    const dp: NormalizedMetricDP = {
      metricName: "claude_code.token.usage",
      unit: "{token}",
      valueDouble: 1000,
      valueInt: null,
      timeUnixNano: 1780000000000000105n,
      startTimeUnixNano: null,
      serviceName: null,
      traceIdAttr: traceId,
      sessionIdAttr: null,
      model: null,
      attributes: {},
      attributesHash: "testhash2",
    };

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd, costSource: schema.traces.costSource })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    // No cost update should have occurred
    expect(row.costUsd).toBeNull();
    expect(row.costSource).toBeNull();
  });
});

// ─── Fallback path tests ──────────────────────────────────────────────────────

describe("correlateCostToTraces — fallback (time-window bigint query)", () => {
  const traceId = `trace-fallback-${RUN_ID}`;
  const spanId = `span-fb-${RUN_ID}`;
  const START_NS = 1780100000000000000n;
  const END_NS   = 1780200000000000000n;

  beforeEach(async () => {
    await cleanup(traceId);
    await insertTrace(traceId);
    await insertSpan({ traceId, spanId, startNs: START_NS, endNs: END_NS });
  });

  afterAll(async () => {
    await cleanup(traceId);
  });

  it("correlates when timeUnixNano is within [start_ns, end_ns]", async () => {
    const midNs = START_NS + (END_NS - START_NS) / 2n;
    const dp = makeCostDP({ traceIdAttr: null, timeUnixNano: midNs, valueDouble: 0.05 });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(row.costUsd).toBeCloseTo(0.05, 6);
  });

  it("correlates when timeUnixNano == start_ns (boundary inclusive)", async () => {
    const dp = makeCostDP({ traceIdAttr: null, timeUnixNano: START_NS, valueDouble: 0.07 });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(row.costUsd).toBeCloseTo(0.07, 6);
  });

  it("REGRESSION (PR #45): does NOT correlate when timeUnixNano == start_ns - 1n", async () => {
    // This is the critical 1-nanosecond boundary test.
    // Float-based comparison (Number(bigint) / 1_000_000) would lose ~256ns precision
    // at 2026 magnitudes, causing start_ns - 1n to incorrectly round to start_ns.
    // The Postgres bigint comparison must be exact.
    const justBefore = START_NS - 1n;
    const dp = makeCostDP({ traceIdAttr: null, timeUnixNano: justBefore, valueDouble: 0.09 });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    // Cost should remain null — no correlation for a point 1ns before the span
    expect(row.costUsd).toBeNull();
  });

  it("REGRESSION (PR #45): DOES correlate when timeUnixNano == start_ns (paired positive case)", async () => {
    const dp = makeCostDP({ traceIdAttr: null, timeUnixNano: START_NS, valueDouble: 0.11 });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(row.costUsd).toBeCloseTo(0.11, 6);
  });

  it("does NOT correlate when timeUnixNano is beyond end_ns", async () => {
    const afterEnd = END_NS + 1n;
    const dp = makeCostDP({ traceIdAttr: null, timeUnixNano: afterEnd, valueDouble: 0.13 });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(row.costUsd).toBeNull();
  });
});

// ─── Idempotency test ─────────────────────────────────────────────────────────

describe("correlateCostToTraces — idempotency", () => {
  const traceId = `trace-idem-${RUN_ID}`;

  beforeEach(async () => {
    await cleanup(traceId);
    await insertTrace(traceId);
  });

  afterAll(async () => {
    await cleanup(traceId);
  });

  // Pin the contract documented in correlate-cost.ts:
  //   correlateCostToTraces is NOT idempotent on its own. Calling it twice
  //   with the same dp WILL double-count cost. Idempotency must come from
  //   the caller — server.ts filters normalized.datapoints to the rows
  //   actually inserted (ON CONFLICT DO NOTHING + RETURNING) before
  //   invoking this function.
  //
  // This test asserts the function INTENTIONALLY double-counts so a future
  // change that quietly adds internal dedup (and breaks the caller contract)
  // would fail loudly.
  it("CONTRACT: applying the same DP twice DOES double-count — caller must pre-dedup via insert returning", async () => {
    const dp = makeCostDP({ traceIdAttr: traceId, timeUnixNano: 1780000000000000200n, valueDouble: 0.01 });

    await correlateCostToTraces(db, [dp]);
    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    // Two calls × $0.01 = $0.02. The function is COALESCE-additive by design.
    // Idempotency-against-retries lives at the integration layer (verified by
    // metrics.integration.test.ts "idempotency: re-POSTing same payload").
    expect(row.costUsd).toBeCloseTo(0.02, 6);
  });
});

// ─── Session-id path tests (Claude Code native cost metrics) ──────────────────

describe("correlateCostToTraces — session-id path", () => {
  const sessionId = `sess-claude-native-${RUN_ID}`;
  const traceId1 = `trace-session-1-${RUN_ID}`;
  const traceId2 = `trace-session-2-${RUN_ID}`;
  const otherSessionTraceId = `trace-other-session-${RUN_ID}`;

  beforeEach(async () => {
    // Clean test rows from previous iterations
    await client`DELETE FROM metrics WHERE attributes_hash IN ('sess-test-1','sess-test-2','sess-test-3','sess-test-4','sess-test-5','sess-test-6')`;
    await cleanup(traceId1);
    await cleanup(traceId2);
    await cleanup(otherSessionTraceId);
  });

  afterAll(async () => {
    await cleanup(traceId1);
    await cleanup(traceId2);
    await cleanup(otherSessionTraceId);
  });

  /**
   * Helper: makes a Claude-Code-native-style cost DP — only sessionIdAttr,
   * NEVER traceIdAttr. This is what the real `claude_code.cost.usage` metric
   * looks like coming from Claude Code's OTEL emitter.
   */
  function makeNativeCostDP(opts: {
    sessionIdAttr: string;
    timeUnixNano: bigint;
    valueDouble: number;
    model?: string;
    attributesHash?: string;
  }): NormalizedMetricDP {
    return {
      metricName: "claude_code.cost.usage",
      unit: "USD",
      valueDouble: opts.valueDouble,
      valueInt: null,
      timeUnixNano: opts.timeUnixNano,
      startTimeUnixNano: null,
      serviceName: "claude-code",
      traceIdAttr: null,                        // ← key: NO trace_id_attr
      sessionIdAttr: opts.sessionIdAttr,
      model: opts.model ?? null,
      attributes: {},
      attributesHash: opts.attributesHash ?? "sess-test-1",
    };
  }

  /** Insert a trace into a specific session. */
  async function insertTraceInSession(traceId: string, sessionId: string, lastSpanAt?: Date): Promise<void> {
    await db.insert(schema.traces).values({
      traceId,
      sessionId,
      projectId: "/test",
      tool: "claude-code",
      lastSpanAt: lastSpanAt ?? null,
    }).onConflictDoNothing();
  }

  it("REGRESSION: cost metric with sessionIdAttr but no traceIdAttr writes to the matching trace (real Claude Code shape)", async () => {
    // This is the exact shape of the bug: a real project's claude_code.cost.usage carries
    // session.id only, and toolkit-hook spans are zero-duration events so the
    // time-window fallback can't match. Without the session-id path, cost stayed NULL.
    await insertTraceInSession(traceId1, sessionId);

    const dp = makeNativeCostDP({
      sessionIdAttr: sessionId,
      timeUnixNano: 1780300000000000100n,
      valueDouble: 0.0779135,
      model: "claude-opus-4-7",
      attributesHash: "sess-test-1",
    });

    await correlateCostToTraces(db, [dp]);

    const [row] = await db.select({
      costUsd: schema.traces.costUsd,
      costSource: schema.traces.costSource,
      model: schema.traces.model,
    }).from(schema.traces).where(eq(schema.traces.traceId, traceId1));

    expect(row.costUsd).toBeCloseTo(0.0779135, 6);
    expect(row.costSource).toBe("native_exact");
    // CAP P3.3: traces.model is NOT set by correlateCostToTraces anymore.
    // Per-turn model now lives in turn_cost_facts.model (classify-owner.ts).
    expect(row.model).toBeNull();
  });

  it("picks the most recent trace when a session has multiple traces", async () => {
    const earlier = new Date("2026-04-30T15:00:00Z");
    const later   = new Date("2026-04-30T16:00:00Z");

    await insertTraceInSession(traceId1, sessionId, earlier);
    await insertTraceInSession(traceId2, sessionId, later);

    const dp = makeNativeCostDP({
      sessionIdAttr: sessionId,
      timeUnixNano: 1780300000000000200n,
      valueDouble: 0.05,
      attributesHash: "sess-test-2",
    });

    await correlateCostToTraces(db, [dp]);

    const [latestRow] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces).where(eq(schema.traces.traceId, traceId2));
    const [earlierRow] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces).where(eq(schema.traces.traceId, traceId1));

    expect(latestRow.costUsd).toBeCloseTo(0.05, 6); // most recent gets the cost
    expect(earlierRow.costUsd).toBeNull();           // earlier untouched
  });

  it("does NOT touch traces in other sessions", async () => {
    const otherSession = `sess-other-${RUN_ID}`;
    await insertTraceInSession(traceId1, sessionId);
    await insertTraceInSession(otherSessionTraceId, otherSession);

    const dp = makeNativeCostDP({
      sessionIdAttr: sessionId,
      timeUnixNano: 1780300000000000300n,
      valueDouble: 0.10,
      attributesHash: "sess-test-3",
    });

    await correlateCostToTraces(db, [dp]);

    const [otherRow] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces).where(eq(schema.traces.traceId, otherSessionTraceId));

    expect(otherRow.costUsd).toBeNull();
  });

  it("skips silently when no trace exists for the session yet", async () => {
    // No trace inserted — cost metric arrives before any span. Should not
    // throw, should not match any trace.
    const dp = makeNativeCostDP({
      sessionIdAttr: `sess-no-trace-${RUN_ID}`,
      timeUnixNano: 1780300000000000400n,
      valueDouble: 0.01,
      attributesHash: "sess-test-4",
    });

    const touched = await correlateCostToTraces(db, [dp]);
    expect(touched.size).toBe(0);
  });

  it("fast path (traceIdAttr) takes precedence over session-id path when both are set", async () => {
    await insertTraceInSession(traceId1, sessionId);
    await insertTraceInSession(traceId2, sessionId, new Date("2030-01-01"));  // most recent in session

    // DP carries BOTH trace_id_attr AND session_id_attr. The fast path should win
    // and target traceId1 (NOT traceId2 which would be picked by session fallback).
    const dp: NormalizedMetricDP = {
      metricName: "claude_code.cost.usage",
      unit: "USD",
      valueDouble: 0.07,
      valueInt: null,
      timeUnixNano: 1780300000000000500n,
      startTimeUnixNano: null,
      serviceName: "claude-code",
      traceIdAttr: traceId1,    // explicit
      sessionIdAttr: sessionId, // also set
      model: null,
      attributes: {},
      attributesHash: "sess-test-5",
    };

    await correlateCostToTraces(db, [dp]);

    const [t1] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces).where(eq(schema.traces.traceId, traceId1));
    const [t2] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces).where(eq(schema.traces.traceId, traceId2));

    expect(t1.costUsd).toBeCloseTo(0.07, 6); // fast-path target
    expect(t2.costUsd).toBeNull();           // session-fallback target — NOT touched
  });

  it("backfills metrics.trace_id_attr after session-path resolution (cost endpoint compatibility)", async () => {
    await insertTraceInSession(traceId1, sessionId);

    // Insert the metric row first (dedupe by attributes_hash + metric_name + time_unix_nano)
    const timeNs = 1780300000000000600n;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES ('test-' || ${RUN_ID} || '-6', 'claude_code.cost.usage', ${timeNs.toString()}::bigint,
              'sess-test-6', '{}'::jsonb, 0.03, NOW(), ${sessionId})
      ON CONFLICT DO NOTHING
    `;

    const dp = makeNativeCostDP({
      sessionIdAttr: sessionId,
      timeUnixNano: timeNs,
      valueDouble: 0.03,
      attributesHash: "sess-test-6",
    });

    await correlateCostToTraces(db, [dp]);

    // The metrics row should now have trace_id_attr populated from the session resolution
    const result = await client`
      SELECT trace_id_attr FROM metrics
      WHERE metric_name = 'claude_code.cost.usage'
        AND time_unix_nano = ${timeNs.toString()}::bigint
        AND attributes_hash = 'sess-test-6'
    ` as unknown as Array<{ trace_id_attr: string | null }>;

    expect(result[0]?.trace_id_attr).toBe(traceId1);
  });
});
