/**
 * Integration tests for the OTLP metrics pipeline.
 *
 * Requires a live PostgreSQL on localhost:5433 (docker compose up -d from arth/).
 *
 * Coverage:
 *   - POST /v1/metrics with valid Sum payload → row in metrics table, 202 response
 *   - traces.costUsd updated after POST (denormalization in same tx)
 *   - Idempotency: re-POSTing the same payload produces the same row count (ON CONFLICT DO NOTHING)
 *   - Gauge / Histogram rejection → 202 with rejectedDataPoints count, 0 rows in DB
 *   - Zero-shape response for GET /api/traces/:id/cost with no metrics
 *   - GET /api/traces/:id/cost returns expected shape with correlated metrics
 *   - perModel grouping correctness
 *   - Malformed body → 400
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, sql } from "drizzle-orm";
import * as schema from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import { app } from "../../server.js";
import { getTestDbUrl } from "../test-db-url.js";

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

async function cleanup(traceId: string): Promise<void> {
  await client`DELETE FROM metrics WHERE trace_id_attr = ${traceId}`;
  await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
  await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
}

// ─── OTLP payload helpers ─────────────────────────────────────────────────────

function makeSumMetricsPayload(opts: {
  traceId?: string;
  timeUnixNano?: string;
  valueDouble?: number;
  model?: string;
  metricName?: string;
}) {
  const dpAttrs: Array<{ key: string; value: Record<string, unknown> }> = [];
  if (opts.traceId) {
    dpAttrs.push({ key: "trace.id", value: { stringValue: opts.traceId } });
  }
  if (opts.model) {
    dpAttrs.push({ key: "gen_ai.request.model", value: { stringValue: opts.model } });
  }
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "claude-code" } },
          ],
        },
        scopeMetrics: [
          {
            metrics: [
              {
                name: opts.metricName ?? "claude_code.cost.usage",
                unit: "USD",
                sum: {
                  dataPoints: [
                    {
                      attributes: dpAttrs,
                      timeUnixNano: opts.timeUnixNano ?? `178000000000000${RUN_ID % 10000}`,
                      asDouble: opts.valueDouble ?? 0.0042,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

async function postMetrics(payload: unknown): Promise<Response> {
  return app.request("/v1/metrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function ingestTrace(traceId: string, opts: { startNs?: bigint; endNs?: bigint } = {}): Promise<void> {
  const startNs = opts.startNs ?? 1780000000000000000n;
  const endNs = opts.endNs ?? 1780000001000000000n;
  await db.insert(schema.traces).values({
    traceId,
    sessionId: `integ-sess-${RUN_ID}`,
    projectId: "/integ/test",
    tool: "claude-code",
  }).onConflictDoNothing();
  await db.insert(schema.spans).values({
    spanId: `integ-span-${traceId}-${RUN_ID}`,
    traceId,
    name: "root",
    startNs,
    endNs,
    durationMs: 1000,
  }).onConflictDoNothing();
}

// ─── POST /v1/metrics tests ───────────────────────────────────────────────────

describe("POST /v1/metrics", () => {
  it("returns 202 with empty partialSuccess for a valid Sum payload", async () => {
    const traceId = `integ-post-basic-${RUN_ID}`;
    await ingestTrace(traceId);

    const payload = makeSumMetricsPayload({
      traceId,
      timeUnixNano: `1780000000000000${RUN_ID % 100}`,
      valueDouble: 0.0042,
      model: "claude-opus-4-5",
    });

    const res = await postMetrics(payload);
    expect(res.status).toBe(202);

    const body = await res.json() as Record<string, unknown>;
    const ps = body.partialSuccess as Record<string, unknown>;
    expect(ps.rejectedDataPoints ?? 0).toBe(0);

    await cleanup(traceId);
  });

  it("writes a row to the metrics table", async () => {
    const traceId = `integ-row-write-${RUN_ID}`;
    const timeNs = `17800000000000${String(RUN_ID).slice(-5)}`;
    await ingestTrace(traceId);

    const payload = makeSumMetricsPayload({
      traceId,
      timeUnixNano: timeNs,
      valueDouble: 0.0123,
      model: "claude-sonnet-4-6",
    });

    await postMetrics(payload);

    const rows = await client`
      SELECT * FROM metrics WHERE trace_id_attr = ${traceId}
    `;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].metric_name).toBe("claude_code.cost.usage");
    expect(Number(rows[0].value_double)).toBeCloseTo(0.0123, 4);
    expect(rows[0].model).toBe("claude-sonnet-4-6");

    await cleanup(traceId);
  });

  it("updates traces.costUsd in the same transaction (denormalization)", async () => {
    const traceId = `integ-denorm-${RUN_ID}`;
    const timeNs = `17800100000000${String(RUN_ID).slice(-4)}`;
    await ingestTrace(traceId);

    const payload = makeSumMetricsPayload({
      traceId,
      timeUnixNano: timeNs,
      valueDouble: 0.0777,
    });

    await postMetrics(payload);

    const [traceRow] = await db.select({ costUsd: schema.traces.costUsd, costSource: schema.traces.costSource })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    expect(traceRow.costUsd).toBeCloseTo(0.0777, 4);
    expect(traceRow.costSource).toBe("native_exact");

    await cleanup(traceId);
  });

  // AC-7 atomicity verification (red-team REVIEW-3): if cost denormalization
  // fails mid-tx, the metrics insert MUST also roll back. We can't easily
  // monkey-patch correlateCostToTraces from a black-box integration test, so
  // we trigger the rollback by sending a payload whose attributes hash will
  // collide with itself (concurrency race) — a more realistic forced failure
  // is to POST a payload that violates a CHECK constraint we don't have, so
  // we use a different but reliable mechanism: open a manual transaction,
  // insert the metric, force an error AFTER the insert, and assert both the
  // metric row and any traces.cost_usd update were rolled back.
  it("AC-7 atomicity: a tx that fails after metrics insert rolls back BOTH metrics AND traces.cost_usd", async () => {
    const traceId = `integ-rollback-${RUN_ID}`;
    const timeNs = 1780900000000000000n + BigInt(parseInt(String(RUN_ID).slice(-4)));
    await ingestTrace(traceId);

    const dp = {
      metricName: "claude_code.cost.usage",
      unit: "USD",
      valueDouble: 0.99,
      valueInt: null,
      timeUnixNano: timeNs,
      startTimeUnixNano: null,
      serviceName: "claude_code",
      traceIdAttr: traceId,
      sessionIdAttr: null,
      model: "claude-sonnet-4-6",
      attributes: { "trace.id": traceId },
      attributesHash: `rollback-test-${RUN_ID}`,
    };

    // Open a tx, insert the metric, run correlate (which UPDATEs traces),
    // then deliberately throw — Drizzle should roll back both writes.
    let threw = false;
    try {
      await db.transaction(async (tx) => {
        await tx.insert(schema.metrics).values({
          id: crypto.randomUUID(),
          ...dp,
          ingestedAt: new Date(),
        });
        const { correlateCostToTraces } = await import("../../ingestion/correlate-cost.js");
        await correlateCostToTraces(tx as unknown as typeof db, [dp]);
        throw new Error("forced rollback");
      });
    } catch (err) {
      threw = err instanceof Error && err.message === "forced rollback";
    }
    expect(threw).toBe(true);

    // Assert metrics row was rolled back
    const metricRows = await db.select().from(schema.metrics).where(eq(schema.metrics.attributesHash, `rollback-test-${RUN_ID}`));
    expect(metricRows.length).toBe(0);

    // Assert traces.cost_usd was NOT updated (still null from ingestTrace)
    const [traceRow] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));
    expect(traceRow.costUsd).toBeNull();

    await cleanup(traceId);
  });

  // Red-team ATTACK-1: cost double-counting on retry. Before the fix,
  // correlateCostToTraces ran over the full input array regardless of which
  // rows ON CONFLICT DO NOTHING actually inserted, so a retry would
  // double-bill cost. This test asserts the dollar value, not just row counts.
  it("ATTACK-1 regression: re-POSTing the same payload does NOT double-count cost", async () => {
    const traceId = `integ-no-double-${RUN_ID}`;
    const timeNs = `17801500000000${String(RUN_ID).slice(-4)}`;
    await ingestTrace(traceId);

    const payload = makeSumMetricsPayload({
      traceId,
      timeUnixNano: timeNs,
      valueDouble: 0.0123,
    });

    await postMetrics(payload);
    await postMetrics(payload); // retry — same payload
    await postMetrics(payload); // retry again

    const [traceRow] = await db.select({ costUsd: schema.traces.costUsd })
      .from(schema.traces)
      .where(eq(schema.traces.traceId, traceId));

    // Three POSTs of $0.0123 must still total $0.0123, not $0.0369.
    expect(traceRow.costUsd).toBeCloseTo(0.0123, 4);

    await cleanup(traceId);
  });

  it("idempotency: re-POSTing the same payload produces the same row count", async () => {
    const traceId = `integ-idem-${RUN_ID}`;
    const timeNs = `17800200000000${String(RUN_ID).slice(-4)}`;
    await ingestTrace(traceId);

    const payload = makeSumMetricsPayload({
      traceId,
      timeUnixNano: timeNs,
      valueDouble: 0.0500,
    });

    // Post twice
    await postMetrics(payload);
    await postMetrics(payload);

    const rows = await client`SELECT * FROM metrics WHERE trace_id_attr = ${traceId}`;
    // ON CONFLICT DO NOTHING on (metric_name, time_unix_nano, attributes_hash)
    expect(rows.length).toBe(1);

    await cleanup(traceId);
  });

  it("Gauge rejection: 202 with rejectedDataPoints count, 0 rows in metrics table", async () => {
    const traceId = `integ-gauge-${RUN_ID}`;
    await ingestTrace(traceId);

    const gaugePayload = {
      resourceMetrics: [
        {
          resource: { attributes: [] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "some.gauge.metric",
                  gauge: {
                    dataPoints: [
                      { attributes: [{ key: "trace.id", value: { stringValue: traceId } }], timeUnixNano: "1780999000000000001", asDouble: 1.0 },
                      { attributes: [{ key: "trace.id", value: { stringValue: traceId } }], timeUnixNano: "1780999000000000002", asDouble: 2.0 },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const res = await postMetrics(gaugePayload);
    expect(res.status).toBe(202);

    const body = await res.json() as Record<string, unknown>;
    const ps = body.partialSuccess as Record<string, unknown>;
    expect(Number(ps.rejectedDataPoints)).toBe(2);

    const rows = await client`SELECT * FROM metrics WHERE trace_id_attr = ${traceId}`;
    expect(rows.length).toBe(0);

    await cleanup(traceId);
  });

  it("Histogram rejection: 202 with rejectedDataPoints count", async () => {
    const payload = {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "some.histogram",
                  histogram: {
                    dataPoints: [
                      { timeUnixNano: "1780999100000000001", count: 5, sum: 100 },
                      { timeUnixNano: "1780999100000000002", count: 3, sum: 60 },
                      { timeUnixNano: "1780999100000000003", count: 2, sum: 40 },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const res = await postMetrics(payload);
    expect(res.status).toBe(202);
    const body = await res.json() as Record<string, unknown>;
    const ps = body.partialSuccess as Record<string, unknown>;
    expect(Number(ps.rejectedDataPoints)).toBe(3);
  });

  it("malformed body returns 400", async () => {
    const res = await app.request("/v1/metrics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json {{{",
    });
    expect(res.status).toBe(400);
  });

  it("missing resourceMetrics returns 400", async () => {
    const res = await postMetrics({ wrongField: [] });
    expect(res.status).toBe(400);
  });

  // Issue #226 — normalizeOtlpMetrics used to run unguarded, so a JSON body
  // that throws inside normalization (asInt: "abc" → BigInt() SyntaxError)
  // returned 500. It must be a 400 client error, matching the traces path.
  it("throwing normalizer input (asInt: \"abc\") returns 400, not 500", async () => {
    const payload = {
      resourceMetrics: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "claude-code" } }] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "claude_code.token.usage",
                  unit: "{tokens}",
                  sum: {
                    dataPoints: [
                      {
                        attributes: [],
                        timeUnixNano: "1780000000000000000",
                        asInt: "abc",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const res = await postMetrics(payload);
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/^Normalization failed:/);
  });

  // Issue #226 — bodies over the 10 MB cap must be rejected with 413 instead
  // of being buffered unbounded (OOM vector).
  it("oversized JSON body (11 MB) returns 413", async () => {
    const res = await app.request("/v1/metrics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"resourceMetrics":["${"x".repeat(11 * 1024 * 1024)}"]}`,
    });
    expect(res.status).toBe(413);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("Payload too large");
  });
});

// ─── GET /api/traces/:traceId/cost tests ─────────────────────────────────────

describe("GET /api/traces/:traceId/cost", () => {
  it("returns zero-shape (NOT 404) for a trace with no correlated metrics", async () => {
    const traceId = `integ-zero-${RUN_ID}`;
    await ingestTrace(traceId);

    const res = await app.request(`/api/traces/${traceId}/cost`);
    expect(res.status).toBe(200);

    const body = await res.json() as Record<string, unknown>;
    expect(body.traceId).toBe(traceId);
    expect(body.costUsd).toBeNull();
    expect(body.costSource).toBeNull();
    expect(body.perModel).toEqual([]);
    expect(body.datapoints).toEqual([]);

    await cleanup(traceId);
  });

  it("returns zero-shape for a completely unknown traceId (no trace row)", async () => {
    const traceId = `integ-unknown-${RUN_ID}`;

    const res = await app.request(`/api/traces/${traceId}/cost`);
    expect(res.status).toBe(200);

    const body = await res.json() as Record<string, unknown>;
    expect(body.traceId).toBe(traceId);
    expect(body.costUsd).toBeNull();
    expect(body.perModel).toEqual([]);
  });

  it("returns correct costUsd and costSource after POST /v1/metrics", async () => {
    const traceId = `integ-get-cost-${RUN_ID}`;
    const timeNs = `17800300000000${String(RUN_ID).slice(-4)}`;
    await ingestTrace(traceId);

    const payload = makeSumMetricsPayload({
      traceId,
      timeUnixNano: timeNs,
      valueDouble: 0.0987,
      model: "claude-opus-4-5",
    });
    await postMetrics(payload);

    const res = await app.request(`/api/traces/${traceId}/cost`);
    expect(res.status).toBe(200);

    const body = await res.json() as Record<string, unknown>;
    expect(body.traceId).toBe(traceId);
    expect(Number(body.costUsd)).toBeCloseTo(0.0987, 4);
    expect(body.costSource).toBe("native_exact");

    await cleanup(traceId);
  });

  it("returns non-empty datapoints array", async () => {
    const traceId = `integ-get-dps-${RUN_ID}`;
    const timeNs = `17800400000000${String(RUN_ID).slice(-4)}`;
    await ingestTrace(traceId);

    const payload = makeSumMetricsPayload({
      traceId,
      timeUnixNano: timeNs,
      valueDouble: 0.0555,
      model: "claude-sonnet-4-6",
    });
    await postMetrics(payload);

    const res = await app.request(`/api/traces/${traceId}/cost`);
    const body = await res.json() as Record<string, unknown>;
    const datapoints = body.datapoints as Array<Record<string, unknown>>;

    expect(datapoints.length).toBeGreaterThanOrEqual(1);
    expect(datapoints[0].timeUnixNano).toBeTruthy();
    expect(typeof datapoints[0].timeUnixNano).toBe("string"); // bigint serialized as string
    expect(typeof Number(datapoints[0].valueDouble)).toBe("number");

    await cleanup(traceId);
  });

  it("perModel grouping: groups by model and sums costUsd", async () => {
    const traceId = `integ-permodel-${RUN_ID}`;
    await ingestTrace(traceId);

    // Post two data points for the same model
    const payload1 = makeSumMetricsPayload({
      traceId,
      timeUnixNano: `17800500000000${String(RUN_ID).slice(-3)}1`,
      valueDouble: 0.01,
      model: "claude-opus-4-5",
    });
    const payload2 = makeSumMetricsPayload({
      traceId,
      timeUnixNano: `17800500000000${String(RUN_ID).slice(-3)}2`,
      valueDouble: 0.02,
      model: "claude-opus-4-5",
    });
    // And one for a different model
    const payload3 = makeSumMetricsPayload({
      traceId,
      timeUnixNano: `17800500000000${String(RUN_ID).slice(-3)}3`,
      valueDouble: 0.05,
      model: "claude-sonnet-4-6",
    });

    await postMetrics(payload1);
    await postMetrics(payload2);
    await postMetrics(payload3);

    const res = await app.request(`/api/traces/${traceId}/cost`);
    const body = await res.json() as Record<string, unknown>;
    const perModel = body.perModel as Array<{ model: string; costUsd: number; datapointCount: number }>;

    expect(perModel.length).toBe(2);

    const opus = perModel.find((r) => r.model === "claude-opus-4-5");
    const sonnet = perModel.find((r) => r.model === "claude-sonnet-4-6");

    expect(opus).toBeTruthy();
    expect(Number(opus!.costUsd)).toBeCloseTo(0.03, 4);
    expect(Number(opus!.datapointCount)).toBe(2);

    expect(sonnet).toBeTruthy();
    expect(Number(sonnet!.costUsd)).toBeCloseTo(0.05, 4);
    expect(Number(sonnet!.datapointCount)).toBe(1);

    await cleanup(traceId);
  });

  it("bigint token fields serialize as strings (not numbers)", async () => {
    const traceId = `integ-bigint-${RUN_ID}`;
    await ingestTrace(traceId);

    // Manually set token fields on the trace to verify serialization
    await db.update(schema.traces).set({
      inputTokens: 1000000n,
      outputTokens: 500000n,
    }).where(eq(schema.traces.traceId, traceId));

    const res = await app.request(`/api/traces/${traceId}/cost`);
    const body = await res.json() as Record<string, unknown>;

    // BigInt fields MUST serialize as strings per the frontend TraceCost contract.
    // (red-team REVIEW-7: previous version was conditional on inputTokens !== null,
    // which would silently pass even if serializeBigInt returned null.)
    expect(body.inputTokens).toBe("1000000");
    expect(body.outputTokens).toBe("500000");
    expect(typeof body.inputTokens).toBe("string");
    expect(typeof body.outputTokens).toBe("string");

    await cleanup(traceId);
  });
});
