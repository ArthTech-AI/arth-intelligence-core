/**
 * reprice-facts.ts — read-time re-pricing of segment totals (DB-free, mocked execute).
 * The SQL expressions themselves are checked against priceRequest on Postgres in
 * packages/engine/src/__tests__/accuracy-invariants.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { repricedSegmentCosts, repricedFactCostSql } from "../reprice-facts";

function mockDb(native: Array<{ trace_id: string; cost_usd: number | null }>, facts: Array<{ trace_id: string; usd: string | null; priced: string }>) {
  const execute = vi.fn()
    .mockResolvedValueOnce({ rows: native })
    .mockResolvedValueOnce({ rows: facts });
  return { execute };
}

describe("repricedSegmentCosts", () => {
  it("re-prices a JSONL-only segment from its facts (stale stored tier cost replaced)", async () => {
    const db = mockDb([{ trace_id: "t1", cost_usd: null }], [{ trace_id: "t1", usd: "30", priced: "2" }]);
    expect(await repricedSegmentCosts(db, [{ traceIdsCsv: "t1", costUsd: 90 }])).toEqual([30]);
  });

  it("keeps the stored value when any trace carries a native cost (never double counted)", async () => {
    const db = mockDb(
      [{ trace_id: "t1", cost_usd: 1.25 }, { trace_id: "t2", cost_usd: null }],
      [{ trace_id: "t2", usd: "5", priced: "1" }],
    );
    expect(await repricedSegmentCosts(db, [{ traceIdsCsv: "t1,t2", costUsd: 1.25 }])).toEqual([1.25]);
  });

  it("keeps the stored value when a trace has no fact rows yet (not classified)", async () => {
    const db = mockDb([{ trace_id: "t1", cost_usd: null }, { trace_id: "t2", cost_usd: null }], [{ trace_id: "t1", usd: "3", priced: "1" }]);
    expect(await repricedSegmentCosts(db, [{ traceIdsCsv: "t1,t2", costUsd: 9 }])).toEqual([9]);
  });

  it("all facts unpriced => null (no cost), not the stale Sonnet guess and not $0", async () => {
    const db = mockDb([{ trace_id: "t1", cost_usd: null }], [{ trace_id: "t1", usd: null, priced: "0" }]);
    expect(await repricedSegmentCosts(db, [{ traceIdsCsv: "t1", costUsd: 18 }])).toEqual([null]);
  });

  it("partially priced => sum of the priced facts", async () => {
    const db = mockDb(
      [{ trace_id: "a", cost_usd: null }, { trace_id: "b", cost_usd: null }],
      [{ trace_id: "a", usd: "2.5", priced: "1" }, { trace_id: "b", usd: null, priced: "0" }],
    );
    expect(await repricedSegmentCosts(db, [{ traceIdsCsv: "a, b", costUsd: 40 }])).toEqual([2.5]);
  });

  it("no trace ids: stored value, and no query is made", async () => {
    const db = { execute: vi.fn() };
    expect(await repricedSegmentCosts(db, [{ traceIdsCsv: null, costUsd: 4 }])).toEqual([4]);
    expect(db.execute).not.toHaveBeenCalled();
  });
});

describe("repricedFactCostSql", () => {
  it("rejects an unsafe alias", () => {
    expect(() => repricedFactCostSql("tcf; DROP TABLE x")).toThrow(/bad alias/);
  });
});
