/**
 * accuracy-invariants.test.ts — DB-level invariants for A2, A3, A4.
 *
 * A2: double-ingesting the same metrics datapoint must not double-count cost.
 * A3: a late span on an outcome-set trace must advance last_span_at (GREATEST).
 * A4: a late span with an earlier ended_at must not shrink duration_ms.
 *
 * Gated on DATABASE_URL (test DB :5433). Run:
 *   DATABASE_URL=postgres://arth:arth@localhost:5433/arth_test \
 *     pnpm --filter @arth/engine test -- accuracy-invariants
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import type { OtlpMetricsBody } from "../ingestion/otlp-normalize.js";
import { RATE_CARD, priceRequest, repricedFactCostSqlText, repricedFactSourceSqlText } from "@arth/shared";

const hasDatabaseUrl = Boolean(process.env["DATABASE_URL"]);
const TEST_URL = process.env["DATABASE_URL"] ?? "postgres://arth:arth@localhost:5433/arth_test";
const RUN = `acc-inv-${Date.now()}`;

describe.skipIf(!hasDatabaseUrl)("Accuracy invariants (real DB)", () => {
  let client: postgres.Sql;
  let db: EngineDb;

  beforeAll(() => {
    client = postgres(TEST_URL);
    db = drizzle(client, { schema });
  });

  afterAll(async () => {
    await client.end();
  });

  // ─── Helpers ────────────────────────────────────────────────────────────────

  async function cleanTrace(traceId: string): Promise<void> {
    await client`DELETE FROM metrics WHERE trace_id_attr = ${traceId}`;
    await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
    await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
  }

  function makeCostBody(opts: {
    traceIdAttr: string;
    timeUnixNano: string;
    valueDouble: number;
    attributesHash: string;
  }): OtlpMetricsBody {
    return {
      resourceMetrics: [
        {
          resource: { attributes: [] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "claude_code.cost.usage",
                  unit: "USD",
                  sum: {
                    dataPoints: [
                      {
                        attributes: [
                          { key: "trace.id", value: { stringValue: opts.traceIdAttr } },
                          // extra attr to ensure hash roundtrip works
                          { key: "test.run", value: { stringValue: RUN } },
                        ],
                        timeUnixNano: opts.timeUnixNano,
                        asDouble: opts.valueDouble,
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

  // ─── A2 — Idempotency guard ──────────────────────────────────────────────────
  describe("A2 — double-ingest same datapoint must not double-count cost", () => {
    const traceId = `a2-trace-${RUN}`;
    const timeNano = "1780000000000000001";
    const costValue = 0.0123;

    beforeAll(async () => {
      await cleanTrace(traceId);
      // Pre-create the trace so correlateCostToTraces can find it by trace_id_attr.
      await client`
        INSERT INTO traces (trace_id, session_id, tool)
        VALUES (${traceId}, ${"sess-" + RUN}, 'claude-code')
        ON CONFLICT (trace_id) DO NOTHING
      `;
    });

    afterAll(async () => {
      await cleanTrace(traceId);
    });

    it("cost_usd unchanged after second identical metrics POST", async () => {
      const { persistOtlpMetrics } = await import("../ingestion/persist-metrics.js");
      const body = makeCostBody({ traceIdAttr: traceId, timeUnixNano: timeNano, valueDouble: costValue, attributesHash: "ignored" });

      const r1 = await persistOtlpMetrics(db, body);
      expect(r1.inserted).toBe(1);

      const r2 = await persistOtlpMetrics(db, body);
      // Duplicate: dedup index fires, nothing new inserted.
      expect(r2.inserted).toBe(0);

      const [trace] = await client<Array<{ cost_usd: string | null }>>`
        SELECT cost_usd FROM traces WHERE trace_id = ${traceId}
      `;
      // cost_usd must equal the original value, not double.
      expect(Number(trace?.cost_usd ?? "0")).toBeCloseTo(costValue, 6);

      const [cnt] = await client<Array<{ n: string }>>`
        SELECT COUNT(*)::text AS n FROM metrics WHERE trace_id_attr = ${traceId}
      `;
      expect(parseInt(cnt?.n ?? "0", 10)).toBe(1);
    });
  });

  // ─── A3 — last_span_at must advance on outcome-set trace ─────────────────────
  describe("A3 — late span advances last_span_at on a finalised trace", () => {
    const traceId = `a3-trace-${RUN}`;
    // A "known good" start time (Jan 2025)
    const startedAt = new Date("2025-01-01T00:00:00Z");
    const endedAt = new Date("2025-01-01T00:01:00Z");

    beforeAll(async () => {
      await cleanTrace(traceId);
      await client`
        INSERT INTO traces (trace_id, session_id, tool, outcome, outcome_source, started_at, ended_at, duration_ms, last_span_at)
        VALUES (
          ${traceId}, ${"sess-" + RUN}, 'claude-code',
          'completed', 'inferred',
          ${startedAt.toISOString()}, ${endedAt.toISOString()},
          60000,
          ${endedAt.toISOString()}
        )
        ON CONFLICT (trace_id) DO NOTHING
      `;
    });

    afterAll(async () => {
      await cleanTrace(traceId);
    });

    it("late span end_ns beyond existing last_span_at → last_span_at advances", async () => {
      const { persistNormalized } = await import("../ingestion/persist.js");
      // span ends 2 min after the original ended_at
      const laterEndedAt = new Date("2025-01-01T00:03:00Z");
      const laterEndNs = BigInt(laterEndedAt.getTime()) * 1_000_000n;
      const laterStartNs = laterEndNs - 1_000_000_000n; // 1 s span

      const result: import("../ingestion/otlp-normalize.js").NormalizeResult = {
        traces: new Map([
          [traceId, {
            traceId,
            sessionId: `sess-${RUN}`,
            startedAt,
            endedAt: laterEndedAt,
            durationMs: 180000,
            spanCount: 1,
          }],
        ]),
        spans: [
          {
            spanId: `a3-late-span-${RUN}`,
            traceId,
            name: "test.late",
            startNs: laterStartNs,
            endNs: laterEndNs,
            durationMs: 1000,
          },
        ],
      };

      await persistNormalized(db, result);

      const [row] = await client<Array<{ last_span_at: string | null }>>`
        SELECT last_span_at FROM traces WHERE trace_id = ${traceId}
      `;
      expect(row?.last_span_at).not.toBeNull();
      const actual = new Date(row!.last_span_at!).getTime();
      // last_span_at should equal or exceed the later span's end time
      expect(actual).toBeGreaterThanOrEqual(laterEndedAt.getTime() - 1000);
      // and definitely not be the original ended_at (Jan 1 00:01)
      expect(actual).toBeGreaterThan(endedAt.getTime());
    });
  });

  // ─── A4 — duration_ms must only ever extend ───────────────────────────────────
  describe("A4 — late out-of-order span must not shrink duration_ms", () => {
    const traceId = `a4-trace-${RUN}`;
    const startedAt = new Date("2025-02-01T00:00:00Z");
    const endedAt1 = new Date("2025-02-01T00:05:00Z"); // 5 min → 300 000 ms
    const earlierEndedAt = new Date("2025-02-01T00:02:00Z"); // 2 min — EARLIER

    beforeAll(async () => {
      await cleanTrace(traceId);
      // Seed a trace that already has 5 min of recorded duration.
      await client`
        INSERT INTO traces (trace_id, session_id, tool, started_at, ended_at, duration_ms)
        VALUES (${traceId}, ${"sess-" + RUN}, 'claude-code', ${startedAt.toISOString()}, ${endedAt1.toISOString()}, 300000)
        ON CONFLICT (trace_id) DO NOTHING
      `;
    });

    afterAll(async () => {
      await cleanTrace(traceId);
    });

    it("ingesting a batch with an earlier ended_at does not shrink duration_ms", async () => {
      const { persistNormalized } = await import("../ingestion/persist.js");

      const result: import("../ingestion/otlp-normalize.js").NormalizeResult = {
        traces: new Map([
          [traceId, {
            traceId,
            sessionId: `sess-${RUN}`,
            startedAt,
            // Batch has an earlier ended_at (2 min)
            endedAt: earlierEndedAt,
            durationMs: 120000,
            spanCount: 1,
          }],
        ]),
        spans: [
          {
            spanId: `a4-early-span-${RUN}`,
            traceId,
            name: "test.early",
            startNs: BigInt(startedAt.getTime()) * 1_000_000n,
            endNs: BigInt(earlierEndedAt.getTime()) * 1_000_000n,
            durationMs: 120000,
          },
        ],
      };

      await persistNormalized(db, result);

      const [row] = await client<Array<{ duration_ms: number | null; ended_at: string | null }>>`
        SELECT duration_ms, ended_at FROM traces WHERE trace_id = ${traceId}
      `;
      // Duration must NOT have shrunk below the 5-min baseline
      expect(row?.duration_ms).toBeGreaterThanOrEqual(300000);
      // ended_at must still be the original (later) end time
      expect(new Date(row!.ended_at!).getTime()).toBeGreaterThanOrEqual(endedAt1.getTime() - 1000);
    });

    it("ingesting a batch with a later ended_at extends duration_ms", async () => {
      const { persistNormalized } = await import("../ingestion/persist.js");
      const laterEndedAt = new Date("2025-02-01T00:10:00Z"); // 10 min → 600 000 ms

      const result: import("../ingestion/otlp-normalize.js").NormalizeResult = {
        traces: new Map([
          [traceId, {
            traceId,
            sessionId: `sess-${RUN}`,
            startedAt,
            endedAt: laterEndedAt,
            durationMs: 600000,
            spanCount: 1,
          }],
        ]),
        spans: [
          {
            spanId: `a4-later-span-${RUN}`,
            traceId,
            name: "test.later",
            startNs: BigInt(startedAt.getTime()) * 1_000_000n,
            endNs: BigInt(laterEndedAt.getTime()) * 1_000_000n,
            durationMs: 600000,
          },
        ],
      };

      await persistNormalized(db, result);

      const [row] = await client<Array<{ duration_ms: number | null }>>`
        SELECT duration_ms FROM traces WHERE trace_id = ${traceId}
      `;
      // Duration must extend to the 10-min mark
      expect(row?.duration_ms).toBeGreaterThanOrEqual(600000);
    });
  });
});

// ─── Read-time re-pricing SQL == priceRequest (exact model id) ──────────────────
// The dashboard re-prices old turn_cost_facts rows on read with SQL generated from
// RATE_CARD (packages/shared/src/reprice-sql.ts). This oracle runs that SQL on
// Postgres over a VALUES list (no tables touched) and compares every row with the
// TypeScript priceRequest() used at ingest.

describe.skipIf(!hasDatabaseUrl)("re-price on read: SQL matches priceRequest for every rate-card id", () => {
  let client: postgres.Sql;
  beforeAll(() => {
    client = postgres(TEST_URL);
  });
  afterAll(async () => {
    await client.end();
  });

  type Row = { model: string | null; input: number; output: number; cw: number; cr: number; costUsd: number | null; costSource: string };
  const shapes: Array<Omit<Row, "model" | "costUsd" | "costSource">> = [
    { input: 1_000_000, output: 1_000_000, cw: 0, cr: 0 },
    { input: 50_000, output: 10_000, cw: 20_000, cr: 30_000 }, // prompt 100,000: Haiku 5.5 low tier
    { input: 50_001, output: 10_000, cw: 20_000, cr: 30_000 }, // prompt 100,001: Haiku 5.5 high tier
    { input: 1_234, output: 567, cw: 0, cr: 89_000 },
  ];

  async function evalRows(rows: Row[]): Promise<Array<{ usd: number | null; src: string }>> {
    const values = rows
      .map((r, i) =>
        `(${i}, ${r.model === null ? "NULL::text" : `'${r.model.replace(/'/g, "''")}'`}, ${r.input}::bigint, ${r.output}::bigint, ` +
        `${r.cw}::bigint, ${r.cr}::bigint, ${r.costUsd === null ? "NULL::double precision" : `${r.costUsd}::double precision`}, '${r.costSource}')`,
      )
      .join(", ");
    const q =
      `SELECT i, ${repricedFactCostSqlText()} AS usd, ${repricedFactSourceSqlText()} AS src FROM (VALUES ${values}) ` +
      `AS t(i, model, input_tok, output_tok, cache_write_tok, cache_read_tok, cost_usd, cost_source) ORDER BY i`;
    const out = await client.unsafe<Array<{ i: number; usd: number | null; src: string }>>(q);
    return out.map((r) => ({ usd: r.usd === null ? null : Number(r.usd), src: r.src }));
  }

  it("every registered id x token shape: SQL USD == priceRequest (stale stored cost ignored)", async () => {
    const rows: Row[] = [];
    for (const model of Object.keys(RATE_CARD)) {
      for (const sh of shapes) rows.push({ model, ...sh, costUsd: 999, costSource: "split_static" });
    }
    const got = await evalRows(rows);
    rows.forEach((r, i) => {
      const want = priceRequest(r.model, { input: r.input, output: r.output, cacheCreation: r.cw, cacheRead: r.cr });
      const g = got[i]!;
      if (want.usd === null) {
        expect(g.usd, `${r.model} ${JSON.stringify(r)}`).toBeNull();
        expect(g.src).toBe("unpriced");
      } else {
        expect(g.usd, `${r.model} ${JSON.stringify(r)}`).not.toBeNull();
        expect(g.usd!).toBeCloseTo(want.usd, 9);
        expect(g.src).toBe("split_static");
      }
    });
  });

  it("before/after for real ids: stale tier prices are replaced on read", async () => {
    const M = 1_000_000;
    const real = (model: string | null, stale: number): Row => ({ model, input: M, output: M, cw: 0, cr: 0, costUsd: stale, costSource: "split_static" });
    const got = await evalRows([
      real("claude-opus-4-8", 90), // stored at the retired opus tier ($15/$75)
      real("claude-opus-5-5", 90),
      real("claude-sonnet-5-5", 18), // stored at the sonnet tier ($3/$15)
      real("claude-haiku-5-5", 1.5),
      real("gpt-4o", 18), // pre-#284 Sonnet fallback
      real("<synthetic>", 0),
    ]);
    expect(got.map((g) => g.usd)).toEqual([30, 24, 12, 3, null, null]); // Haiku 5.5: 1M prompt > 100k => high tier 0.50/2.50
    expect(got.map((g) => g.src)).toEqual(["split_static", "split_static", "split_static", "split_static", "unpriced", "unpriced"]);
  });

  it("native and token-less rows keep the stored value; stored 'unpriced' re-reads once the id is registered", async () => {
    const got = await evalRows([
      { model: "claude-opus-4-8", input: 1_000_000, output: 0, cw: 0, cr: 0, costUsd: 7.5, costSource: "native_exact" },
      { model: "claude-opus-4-8", input: 0, output: 0, cw: 0, cr: 0, costUsd: 0.42, costSource: "split_static" }, // hook cost without tokens
      { model: "claude-opus-4-8", input: 1_000_000, output: 0, cw: 0, cr: 0, costUsd: null, costSource: "unpriced" },
      { model: "claude-opus-4-8", input: 1_000_000, output: 0, cw: 0, cr: 0, costUsd: null, costSource: "expected_but_missing" },
    ]);
    expect(got).toEqual([
      { usd: 7.5, src: "native_exact" },
      { usd: 0.42, src: "split_static" },
      { usd: 5, src: "split_static" },
      { usd: null, src: "expected_but_missing" },
    ]);
  });
});

