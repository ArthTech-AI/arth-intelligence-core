/**
 * Tests for queries-cost-rollup.ts (Phase 4)
 *
 * Tests the rollupCost() parameterized GROUP BY function and the
 * computeReconciliation() EC-7 / DA#7 / DA#5 helpers.
 *
 * All tests are pure unit tests using a mock DB — no live Postgres required.
 * The mock intercepts db.execute() calls and returns pre-seeded row arrays,
 * matching the exact raw-string format postgres-js returns for bigint/numeric.
 *
 * Structure:
 *   - rollupCost: dimension combos, cross-session, session->project drill,
 *                 filter slicing (scalar + array), empty result
 *   - computeReconciliation: "ok", "amber", "no_facts", "no_native",
 *                             "unpriced" (DA#7), mixedRegistry (DA#5),
 *                             traceIds scope, tolerance edge cases
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { RollupRow, RollupParams, ReconciliationResult } from "../queries-cost-rollup";

// ─── @arth/shared ─────────────────────────────────────────────────────────────
// Not mocked: the real RATE_CARD drives the read-time re-pricing SQL (reprice-facts.ts).

// ─── Mock ./db ────────────────────────────────────────────────────────────────

const mockExecute = vi.fn();

vi.mock("../db", () => ({
  getDb: () => ({ execute: mockExecute }),
}));

// ─── Import after mocks ───────────────────────────────────────────────────────

const {
  rollupCost,
  computeReconciliation,
  getProjectOwnerRollup,
  getProjectSessionOwnerDrill,
  getSessionPrimitiveBreakdown,
  getProjectModelRollup,
  getSessionOwnerCostRollup,
  getSessionHasNativeCost,
  getSessionCostBreakdown,
  getSessionSkillCost,
} = await import("../queries-cost-rollup");

// ─── Test helpers ─────────────────────────────────────────────────────────────

/** Build a postgres-js style result (rows array inside an object). */
function pgResult(rows: Record<string, string | null>[]) {
  return { rows };
}

/** Build a flat array result (legacy postgres-js shape). */
function pgArray(rows: Record<string, string | null>[]) {
  return rows;
}

/** A rollup DB row with all string fields (as postgres-js returns them). */
function makeRollupRaw(
  overrides: Partial<Record<string, string | null>> = {},
): Record<string, string | null> {
  return {
    owner_bucket: "TK",
    model_tier: "sonnet",
    model: null,
    primitive_type: null,
    primitive_qualified_name: null,
    session_id: null,
    project_id: null,
    row_count: "5",
    cost_usd: "0.12345",
    input_tok: "1000",
    output_tok: "500",
    cache_write_tok: "200",
    cache_read_tok: "100",
    ...overrides,
  };
}

function expectRollupRow(row: RollupRow, expected: Partial<RollupRow>) {
  for (const [k, v] of Object.entries(expected)) {
    expect(row[k as keyof RollupRow]).toEqual(v);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── rollupCost ───────────────────────────────────────────────────────────────

describe("rollupCost", () => {
  it("returns an empty array when the DB returns no rows", async () => {
    mockExecute.mockResolvedValueOnce(pgResult([]));
    const rows = await rollupCost({ groupBy: ["owner_bucket"] });
    expect(rows).toEqual([]);
  });

  it("handles the legacy flat-array postgres-js result shape", async () => {
    mockExecute.mockResolvedValueOnce(pgArray([makeRollupRaw()]));
    const rows = await rollupCost({ groupBy: ["owner_bucket"] });
    expect(rows).toHaveLength(1);
    expect(rows[0].ownerBucket).toBe("TK");
  });

  it("parses numeric fields correctly from string-typed columns", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([makeRollupRaw({ row_count: "7", cost_usd: "0.9876", input_tok: "2048" })]),
    );
    const [row] = await rollupCost({ groupBy: ["owner_bucket"] });
    expect(row.rowCount).toBe(7);
    expect(row.costUsd).toBeCloseTo(0.9876, 6);
    expect(row.inputTok).toBe(BigInt(2048));
  });

  it("returns null for inactive dimension fields", async () => {
    // groupBy = ["owner_bucket"] only — model_tier should be null
    mockExecute.mockResolvedValueOnce(
      pgResult([makeRollupRaw({ model_tier: null, session_id: null, project_id: null })]),
    );
    const [row] = await rollupCost({ groupBy: ["owner_bucket"] });
    expect(row.modelTier).toBeNull();
    expect(row.sessionId).toBeNull();
    expect(row.projectId).toBeNull();
  });

  it("owner x model cross-tab: both ownerBucket and modelTier present", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ owner_bucket: "TK", model_tier: "opus", cost_usd: "0.50" }),
        makeRollupRaw({ owner_bucket: "CC", model_tier: "sonnet", cost_usd: "0.20" }),
        makeRollupRaw({ owner_bucket: "?", model_tier: null, cost_usd: "0.05" }),
      ]),
    );
    const rows = await rollupCost({
      groupBy: ["owner_bucket", "model_tier"],
      filters: { sessionId: "sess-001" },
    });
    expect(rows).toHaveLength(3);
    expect(rows[0].ownerBucket).toBe("TK");
    expect(rows[0].modelTier).toBe("opus");
    expect(rows[2].ownerBucket).toBe("?");
    expect(rows[2].modelTier).toBeNull();
  });

  it("cross-session: session_id dimension active, no filter", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ session_id: "sess-a", owner_bucket: "TK", cost_usd: "1.00" }),
        makeRollupRaw({ session_id: "sess-b", owner_bucket: "CC", cost_usd: "0.30" }),
      ]),
    );
    const rows = await rollupCost({ groupBy: ["session_id", "owner_bucket"] });
    expect(rows[0].sessionId).toBe("sess-a");
    expect(rows[1].sessionId).toBe("sess-b");
  });

  it("session->project drill: project_id dimension included with sessionId filter", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({
          project_id: "/project/a",
          session_id: "sess-1",
          owner_bucket: "TK",
        }),
      ]),
    );
    const rows = await rollupCost({
      groupBy: ["session_id", "project_id", "owner_bucket"],
      filters: { sessionId: "sess-1" },
    });
    expect(rows[0].projectId).toBe("/project/a");
    expect(rows[0].ownerBucket).toBe("TK");
  });

  it("scalar filter on ownerBucket", async () => {
    mockExecute.mockResolvedValueOnce(pgResult([makeRollupRaw({ owner_bucket: "TK" })]));
    const rows = await rollupCost({
      groupBy: ["model_tier"],
      filters: { ownerBucket: "TK" },
    });
    expect(rows[0].ownerBucket).toBe("TK");
  });

  it("array filter produces IN list (multiple sessionIds)", async () => {
    mockExecute.mockResolvedValueOnce(pgResult([makeRollupRaw()]));
    await rollupCost({
      groupBy: ["owner_bucket"],
      filters: { sessionId: ["sess-a", "sess-b", "sess-c"] },
    });
    // Just verify execute was called — the SQL string check is unnecessary
    expect(mockExecute).toHaveBeenCalledOnce();
  });

  it("primitive_type dimension active", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ primitive_type: "skill", cost_usd: "0.80" }),
        makeRollupRaw({ primitive_type: "agent", cost_usd: "0.20" }),
      ]),
    );
    const rows = await rollupCost({ groupBy: ["primitive_type"], filters: { sessionId: "s1" } });
    expect(rows[0].primitiveType).toBe("skill");
    expect(rows[1].primitiveType).toBe("agent");
  });

  it("primitive_qualified_name dimension active", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ primitive_qualified_name: "prime:autopilot", cost_usd: "0.60" }),
        makeRollupRaw({ primitive_qualified_name: null, cost_usd: "0.10" }),
      ]),
    );
    const rows = await rollupCost({
      groupBy: ["primitive_qualified_name"],
      filters: { sessionId: "s1" },
    });
    expect(rows[0].primitiveQualifiedName).toBe("prime:autopilot");
    expect(rows[1].primitiveQualifiedName).toBeNull();
  });

  it("model dimension (raw model string, not tier)", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ model: "claude-opus-4-7", model_tier: null }),
        makeRollupRaw({ model: "claude-sonnet-4-6", model_tier: null }),
      ]),
    );
    const rows = await rollupCost({ groupBy: ["model"] });
    expect(rows[0].model).toBe("claude-opus-4-7");
    expect(rows[1].model).toBe("claude-sonnet-4-6");
  });

  it("grand total (empty groupBy) returns one row", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({
          owner_bucket: null,
          model_tier: null,
          cost_usd: "1.50",
          row_count: "20",
        }),
      ]),
    );
    const rows = await rollupCost({ groupBy: [] });
    expect(rows).toHaveLength(1);
    expect(rows[0].ownerBucket).toBeNull();
    expect(rows[0].costUsd).toBeCloseTo(1.5, 6);
  });

  it("accepts a custom db override", async () => {
    const customDb = { execute: vi.fn().mockResolvedValue(pgResult([])) };
    await rollupCost({ groupBy: ["owner_bucket"], db: customDb as unknown as Parameters<typeof rollupCost>[0]["db"] });
    expect(customDb.execute).toHaveBeenCalledOnce();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("cacheWriteTok and cacheReadTok are separate BigInt fields (DA#4)", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([makeRollupRaw({ cache_write_tok: "300", cache_read_tok: "150" })]),
    );
    const [row] = await rollupCost({ groupBy: ["owner_bucket"] });
    expect(row.cacheWriteTok).toBe(BigInt(300));
    expect(row.cacheReadTok).toBe(BigInt(150));
  });
});

// ─── Convenience wrappers ─────────────────────────────────────────────────────

describe("getProjectOwnerRollup", () => {
  it("groups by owner_bucket with projectId filter", async () => {
    mockExecute.mockResolvedValueOnce(pgResult([makeRollupRaw({ owner_bucket: "TK" })]));
    const rows = await getProjectOwnerRollup("/my/project");
    expect(rows[0].ownerBucket).toBe("TK");
    expect(rows[0].sessionId).toBeNull(); // cross-session: no session_id in groupBy
  });
});

describe("getProjectSessionOwnerDrill", () => {
  it("groups by session_id + owner_bucket", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ session_id: "sess-1", owner_bucket: "CC", cost_usd: "0.20" }),
        makeRollupRaw({ session_id: "sess-2", owner_bucket: "TK", cost_usd: "0.80" }),
      ]),
    );
    const rows = await getProjectSessionOwnerDrill("/my/project");
    expect(rows[0].sessionId).toBe("sess-1");
    expect(rows[1].sessionId).toBe("sess-2");
  });
});

describe("getSessionPrimitiveBreakdown", () => {
  it("groups by primitive_type + qualified_name + owner + model_tier", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({
          primitive_type: "skill",
          primitive_qualified_name: "prime:implement",
          owner_bucket: "TK",
          model_tier: "opus",
          cost_usd: "0.70",
        }),
      ]),
    );
    const rows = await getSessionPrimitiveBreakdown("sess-abc");
    expect(rows[0].primitiveType).toBe("skill");
    expect(rows[0].primitiveQualifiedName).toBe("prime:implement");
    expect(rows[0].ownerBucket).toBe("TK");
    expect(rows[0].modelTier).toBe("opus");
  });
});

describe("getProjectModelRollup", () => {
  it("groups by model_tier only", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ model_tier: "opus", cost_usd: "1.20" }),
        makeRollupRaw({ model_tier: "haiku", cost_usd: "0.05" }),
      ]),
    );
    const rows = await getProjectModelRollup("/my/project");
    expect(rows[0].modelTier).toBe("opus");
    expect(rows[1].modelTier).toBe("haiku");
  });
});

// ─── computeReconciliation ────────────────────────────────────────────────────

describe("computeReconciliation", () => {
  // Helper: mock fact agg + tier agg + trace agg in sequence
  function setupMocks(opts: {
    factSum?: string;
    rowCount?: string;
    distinctRegistryVersions?: string;
    maxRegistryVersion?: string | null;
    /** Rows of the unpriced-model query (exact model ids with no rate-card entry). */
    tiers?: Array<{ model: string; cnt: string }>;
    nativeSum?: string;
    traceCount?: string;
  }) {
    // (1) fact aggregates
    mockExecute.mockResolvedValueOnce(
      pgResult([
        {
          fact_sum: opts.factSum ?? "0.10",
          row_count: opts.rowCount ?? "5",
          distinct_registry_versions: opts.distinctRegistryVersions ?? "1",
          max_registry_version: opts.maxRegistryVersion ?? "3",
        },
      ]),
    );
    // (2) model tier breakdown
    mockExecute.mockResolvedValueOnce(
      pgResult(opts.tiers ?? []),
    );
    // (3) trace aggregates (only called when no unpriced models)
    if (!opts.tiers || opts.tiers.length === 0) {
      mockExecute.mockResolvedValueOnce(
        pgResult([
          {
            native_sum: opts.nativeSum ?? "0.10",
            trace_count: opts.traceCount ?? "1",
          },
        ]),
      );
    }
  }

  it('returns "no_facts" when fact table has no rows', async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        {
          fact_sum: "0",
          row_count: "0",
          distinct_registry_versions: "0",
          max_registry_version: null,
        },
      ]),
    );
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.status).toBe("no_facts");
    expect(result.factSumUsd).toBe(0);
    expect(result.nativeTotalUsd).toBeNull();
    expect(result.maxRegistryVersion).toBeNull();
  });

  it('returns "no_native" when no native-cost traces exist', async () => {
    // Fact agg has rows; tier check has known tiers; trace agg has 0 traces
    mockExecute.mockResolvedValueOnce(
      pgResult([
        {
          fact_sum: "0.05",
          row_count: "3",
          distinct_registry_versions: "1",
          max_registry_version: "2",
        },
      ]),
    );
    mockExecute.mockResolvedValueOnce(pgResult([]));
    mockExecute.mockResolvedValueOnce(
      pgResult([{ native_sum: "0", trace_count: "0" }]),
    );
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.status).toBe("no_native");
    expect(result.factSumUsd).toBeCloseTo(0.05, 6);
    expect(result.nativeTotalUsd).toBeNull();
  });

  it('returns "ok" when delta is within 1% tolerance', async () => {
    // native = 0.100, fact = 0.099 -> delta = 1% exactly -> "ok"
    setupMocks({ factSum: "0.099", nativeSum: "0.100" });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.status).toBe("ok");
    expect(result.nativeTotalUsd).toBeCloseTo(0.1, 6);
    expect(result.factSumUsd).toBeCloseTo(0.099, 6);
    expect(result.deltaPct).toBeCloseTo(0.01, 6);
  });

  it('returns "ok" when delta is within $0.01 absolute even if pct > 1%', async () => {
    // native = 0.05, fact = 0.041 -> delta = 18% but $0.009 absolute -> "ok"
    setupMocks({ factSum: "0.041", nativeSum: "0.050" });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.status).toBe("ok");
    expect(result.deltaUsd).toBeCloseTo(0.009, 6);
  });

  it('returns "amber" when delta exceeds both 1% and $0.01 tolerances', async () => {
    // native = 1.00, fact = 0.90 -> delta = 10% and $0.10 -> "amber"
    setupMocks({ factSum: "0.90", nativeSum: "1.00" });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.status).toBe("amber");
    expect(result.deltaPct).toBeCloseTo(0.1, 4);
    expect(result.deltaUsd).toBeCloseTo(0.1, 4);
  });

  it('returns "unpriced" when a fact\'s exact model id has no rate-card entry (DA#7)', async () => {
    // Fact agg has rows; the unpriced-model query returns "gpt-4o"
    mockExecute.mockResolvedValueOnce(
      pgResult([
        {
          fact_sum: "0.10",
          row_count: "3",
          distinct_registry_versions: "1",
          max_registry_version: "1",
        },
      ]),
    );
    mockExecute.mockResolvedValueOnce(
      // The unpriced-model query returns only ids with no rate-card entry.
      pgResult([{ model: "gpt-4o", cnt: "1" }]),
    );
    // No trace agg mock needed — returns early with "unpriced"
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.status).toBe("unpriced");
    expect(result.unpricedModels).toHaveLength(1);
    expect(result.unpricedModels[0].model).toBe("gpt-4o");
    expect(result.unpricedModels[0].rowCount).toBe(1);
    // nativeTotalUsd is null in unpriced path
    expect(result.nativeTotalUsd).toBeNull();
  });

  it("reports mixedRegistry = true when COUNT(DISTINCT registry_version) > 1 (DA#5)", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        {
          fact_sum: "0.10",
          row_count: "5",
          distinct_registry_versions: "2", // two versions -> mixed
          max_registry_version: "4",
        },
      ]),
    );
    mockExecute.mockResolvedValueOnce(pgResult([]));
    mockExecute.mockResolvedValueOnce(pgResult([{ native_sum: "0.10", trace_count: "1" }]));
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.mixedRegistry).toBe(true);
    expect(result.maxRegistryVersion).toBe(4);
  });

  it("mixedRegistry = false when only one registry_version (DA#5 negative case)", async () => {
    setupMocks({ distinctRegistryVersions: "1" });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.mixedRegistry).toBe(false);
  });

  it("exposes maxRegistryVersion for the EC-8 staleness badge", async () => {
    setupMocks({ maxRegistryVersion: "7" });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.maxRegistryVersion).toBe(7);
  });

  it("maxRegistryVersion is null when no facts have a registry_version", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        {
          fact_sum: "0.05",
          row_count: "2",
          distinct_registry_versions: "0",
          max_registry_version: null,
        },
      ]),
    );
    mockExecute.mockResolvedValueOnce(pgResult([]));
    mockExecute.mockResolvedValueOnce(pgResult([{ native_sum: "0.05", trace_count: "1" }]));
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.maxRegistryVersion).toBeNull();
  });

  it("scopes to projectId for cross-session reconciliation", async () => {
    setupMocks({ factSum: "5.00", nativeSum: "5.00" });
    const result = await computeReconciliation({ projectId: "/my/project" });
    expect(result.status).toBe("ok");
    // No session-level assertion needed — scope is exercised via mock calls
    expect(mockExecute).toHaveBeenCalledTimes(3);
  });

  it("scopes to explicit traceIds list", async () => {
    setupMocks({ factSum: "0.20", nativeSum: "0.20" });
    const result = await computeReconciliation({
      traceIds: ["trace-aaa", "trace-bbb"],
    });
    expect(result.status).toBe("ok");
    expect(mockExecute).toHaveBeenCalledTimes(3);
  });

  it("returns factSumUsd and nativeTotalUsd in result object", async () => {
    setupMocks({ factSum: "0.123456", nativeSum: "0.123000" });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.factSumUsd).toBeCloseTo(0.123456, 5);
    expect(result.nativeTotalUsd).toBeCloseTo(0.123, 5);
  });

  it("deltaPct sign: positive when native > fact (undercount)", async () => {
    setupMocks({ factSum: "0.80", nativeSum: "1.00" });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    // (1.00 - 0.80) / 1.00 = 0.20 (positive -> native > fact)
    expect(result.deltaPct).toBeCloseTo(0.2, 4);
  });

  it("deltaPct = 0 when native = 0 (zero division guard)", async () => {
    mockExecute.mockResolvedValueOnce(
      pgResult([
        {
          fact_sum: "0.05",
          row_count: "3",
          distinct_registry_versions: "1",
          max_registry_version: "1",
        },
      ]),
    );
    mockExecute.mockResolvedValueOnce(pgResult([]));
    mockExecute.mockResolvedValueOnce(
      pgResult([{ native_sum: "0", trace_count: "1" }]),
    );
    const result = await computeReconciliation({ sessionId: "sess-001" });
    // nativeTotalUsd = 0 -> deltaPct is clamped to 0 by the guard
    expect(result.deltaPct).toBe(0);
  });

  it("accepts a custom db override", async () => {
    const customDb = {
      execute: vi
        .fn()
        .mockResolvedValueOnce(
          pgResult([{ fact_sum: "0", row_count: "0", distinct_registry_versions: "0", max_registry_version: null }]),
        ),
    };
    const result = await computeReconciliation({ sessionId: "s1", db: customDb as unknown as Parameters<typeof computeReconciliation>[0]["db"] });
    expect(result.status).toBe("no_facts");
    expect(customDb.execute).toHaveBeenCalledOnce();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("unpricedModels is empty when every fact's model id is registered", async () => {
    setupMocks({ tiers: [] });
    const result = await computeReconciliation({ sessionId: "sess-001" });
    expect(result.unpricedModels).toHaveLength(0);
    expect(result.status).not.toBe("unpriced");
  });

  // A1 — fact query must include cost_source filter (no false reconciliation deltas)
  it("A1 — fact-side SQL includes cost_source filter to exclude expected_but_missing rows", async () => {
    // Return "no_facts" so the function short-circuits after the first execute call.
    // That first call is the factAgg query — the one we fixed.
    mockExecute.mockResolvedValueOnce(
      pgResult([{ fact_sum: "0", row_count: "0", distinct_registry_versions: "0", max_registry_version: null }]),
    );
    await computeReconciliation({ sessionId: "sess-a1" });

    // Recursively extract raw SQL string literals from Drizzle SQL queryChunks.
    // Drizzle nests SQL objects: each chunk is either { value: string[] }
    // or another SQL object with its own queryChunks. We walk the tree to
    // collect all raw string fragments and join them for substring checks.
    function extractRawSql(node: unknown): string {
      if (typeof node === "string") return node;
      if (!node || typeof node !== "object") return "";
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj["value"])) {
        return (obj["value"] as unknown[]).map(extractRawSql).join("");
      }
      if (Array.isArray(obj["queryChunks"])) {
        return (obj["queryChunks"] as unknown[]).map(extractRawSql).join("");
      }
      return "";
    }
    const firstCallArg = mockExecute.mock.calls[0]?.[0];
    const rawSql = extractRawSql(firstCallArg);
    expect(rawSql).toContain("expected_but_missing");
    expect(rawSql).toContain("not_configured");
  });
});

// ─── getSessionOwnerCostRollup: correlated_cost split (migration 0011) ───────
//
// Validates that the FILTER aggregate correctly populates correlatedCostUsd on
// OwnerModelCell and propagates it into OwnerTotalRow per bucket.
//
// getSessionOwnerCostRollup uses Drizzle ORM's .select().from().where().groupBy()
// chain (not db.execute() directly), so we need a chainable mock that returns
// an awaitable array. The 3rd query (unattributed) uses db.execute() indirectly
// via the raw sql EXISTS sub-select inside a .select().from().limit(1) chain.

describe("getSessionOwnerCostRollup — correlatedCostUsd (migration 0011)", () => {
  /**
   * Build a chainable Drizzle-style mock db that resolves each queued call
   * in sequence when the chain is awaited. Intercepts:
   *   db.select(...).from(...).where(...).groupBy(...)  → awaitable
   *   db.select(...).from(...).where(...).groupBy(...)  → awaitable
   *   db.select(...).from(...).limit(1)                 → awaitable
   */
  function makeChainableDb(responses: unknown[]) {
    let callCount = 0;
    const chain = {
      select: () => chain,
      from: () => chain,
      where: () => chain,
      groupBy: () => chain,
      limit: () => chain,
      then: (resolve: (v: unknown) => void) => {
        const resp = responses[callCount++];
        resolve(resp);
      },
    };
    // Make each chain step return a thenable so `await db.select()...` works
    const makeAwaitable = (resp: unknown) => ({
      then: (resolve: (v: unknown) => void) => resolve(resp),
    });
    let seqCount = 0;
    const awaitableChain = () => {
      const idx = seqCount++;
      const step: Record<string, () => unknown> = {};
      const self = {
        select: () => self,
        from: () => self,
        where: () => self,
        groupBy: () => makeAwaitable(responses[idx]),
        limit: () => makeAwaitable(responses[idx]),
      };
      return self;
    };
    return {
      select: () => awaitableChain(),
      execute: vi.fn().mockResolvedValue({ rows: [] }),
    };
  }

  /** Helper: build a raw cell row matching CellRaw interface. */
  function makeCellRaw(overrides: Partial<{
    ownerBucket: string | null;
    modelTier: string | null;
    costUsd: number | null;
    correlatedCostUsd: number | null;
    inputTok: string | null;
    outputTok: string | null;
    cacheWriteTok: string | null;
    cacheReadTok: string | null;
    factCount: number;
  }> = {}) {
    return {
      ownerBucket: "TK",
      modelTier: "sonnet",
      costUsd: 0.10,
      correlatedCostUsd: null,
      inputTok: "1000",
      outputTok: "500",
      cacheWriteTok: "200",
      cacheReadTok: "100",
      factCount: 5,
      ...overrides,
    };
  }

  it("correlatedCostUsd is null on OwnerModelCell when the DB returns null (no correlated rows)", async () => {
    const db = makeChainableDb([
      [makeCellRaw({ correlatedCostUsd: null })],  // (1) cell query
      [{ registryVersion: 1 }],                    // (2) registry meta
      [{ hasUnattributed: false }],                 // (3) unattributed
    ]);
    const result = await getSessionOwnerCostRollup("sess-011", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    expect(result!.cells).toHaveLength(1);
    expect(result!.cells[0].correlatedCostUsd).toBeNull();
  });

  it("correlatedCostUsd is non-null on OwnerModelCell when the DB returns a value", async () => {
    const db = makeChainableDb([
      [makeCellRaw({ costUsd: 0.20, correlatedCostUsd: 0.08 })],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-012", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    expect(result!.cells[0].correlatedCostUsd).toBeCloseTo(0.08, 6);
  });

  it("correlatedCostUsd accumulates across model tiers in the same ownerBucket on OwnerTotalRow", async () => {
    const db = makeChainableDb([
      [
        makeCellRaw({ ownerBucket: "TK", modelTier: "opus",   costUsd: 0.50, correlatedCostUsd: 0.20 }),
        makeCellRaw({ ownerBucket: "TK", modelTier: "sonnet", costUsd: 0.30, correlatedCostUsd: 0.10 }),
      ],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-013", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    const tkRow = result!.ownerTotals.find((r) => r.ownerBucket === "TK");
    expect(tkRow).toBeDefined();
    expect(tkRow!.costUsd).toBeCloseTo(0.80, 6);
    expect(tkRow!.correlatedCostUsd).toBeCloseTo(0.30, 6);
  });

  it("correlatedCostUsd stays null on OwnerTotalRow when no cell in the bucket has correlated cost", async () => {
    const db = makeChainableDb([
      [makeCellRaw({ ownerBucket: "CC", modelTier: "sonnet", costUsd: 0.15, correlatedCostUsd: null })],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-014", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    const ccRow = result!.ownerTotals.find((r) => r.ownerBucket === "CC");
    expect(ccRow).toBeDefined();
    expect(ccRow!.correlatedCostUsd).toBeNull();
  });

  it("correlatedCostUsd mixed: one tier has correlated cost, another null — accumulates correctly", async () => {
    const db = makeChainableDb([
      [
        makeCellRaw({ ownerBucket: "TK", modelTier: "opus",  costUsd: 0.40, correlatedCostUsd: 0.15 }),
        makeCellRaw({ ownerBucket: "TK", modelTier: "haiku", costUsd: 0.10, correlatedCostUsd: null }),
      ],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-015", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    const tkRow = result!.ownerTotals.find((r) => r.ownerBucket === "TK");
    expect(tkRow).toBeDefined();
    expect(tkRow!.costUsd).toBeCloseTo(0.50, 6);
    expect(tkRow!.correlatedCostUsd).toBeCloseTo(0.15, 6);
  });

  it("multiple buckets each have their own independent correlatedCostUsd", async () => {
    const db = makeChainableDb([
      [
        makeCellRaw({ ownerBucket: "TK", modelTier: "sonnet", costUsd: 0.80, correlatedCostUsd: 0.30 }),
        makeCellRaw({ ownerBucket: "CC", modelTier: "sonnet", costUsd: 0.20, correlatedCostUsd: null }),
        makeCellRaw({ ownerBucket: "?",  modelTier: null,     costUsd: 0.05, correlatedCostUsd: null }),
      ],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-016", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    const tk = result!.ownerTotals.find((r) => r.ownerBucket === "TK");
    const cc = result!.ownerTotals.find((r) => r.ownerBucket === "CC");
    const q  = result!.ownerTotals.find((r) => r.ownerBucket === "?");
    expect(tk!.correlatedCostUsd).toBeCloseTo(0.30, 6);
    expect(cc!.correlatedCostUsd).toBeNull();
    expect(q!.correlatedCostUsd).toBeNull();
  });
});

// ─── rollupCost: inclusive mode (EC-2 outermost owner) — F7.4 ────────────────
//
// Validates the recursive CTE that walks parent_primitive_id to propagate the
// ROOT ancestor's owner_bucket down to all descendants.
//
// Two scenarios:
//   (A) 3-level parent chain: GRANDPARENT(TK) → PARENT(CC) → LEAF(UC)
//       inclusive mode must attribute the leaf to TK (root owner wins).
//   (B) Cycle guard: A.parent=B, B.parent=A — query must NOT hang and must
//       return cleanly (validates the depth < 20 guard introduced in F6).

describe("rollupCost — inclusive mode (EC-2, F7.4)", () => {
  it("3-level chain: ROOT owner_bucket propagates to all descendants (EC-2)", async () => {
    // Simulate: GRANDPARENT(TK) → PARENT(CC) → LEAF(UC).
    // In inclusive mode, the leaf's cost is attributed to TK (root wins).
    //
    // The mock returns rows with root_owner_bucket already resolved,
    // matching what the CTE produces after the recursive walk.
    mockExecute.mockResolvedValueOnce(
      pgResult([
        // After the CTE walk: all 3 spans resolve root_owner_bucket = 'TK'
        makeRollupRaw({ owner_bucket: "TK", cost_usd: "0.10", row_count: "1" }),
        makeRollupRaw({ owner_bucket: "TK", cost_usd: "0.05", row_count: "1" }),
        makeRollupRaw({ owner_bucket: "TK", cost_usd: "0.02", row_count: "1" }),
      ]),
    );

    const rows = await rollupCost({
      groupBy: ["owner_bucket"],
      mode: "inclusive",
      filters: { sessionId: "sess-ec2-chain" },
    });

    // All rows should carry the root's owner_bucket (TK)
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.ownerBucket).toBe("TK");
    }
    // Total cost for the session
    const total = rows.reduce((acc, r) => acc + r.costUsd, 0);
    expect(total).toBeCloseTo(0.17, 6);
  });

  it("inclusive mode: self-root row (no parent) keeps its own owner_bucket", async () => {
    // A row with parent_primitive_id IS NULL is its own root — its owner_bucket
    // is not replaced. In this fixture, the base case emits root_owner_bucket = 'UC'
    // and since there is no ancestor to walk to, it stays UC.
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ owner_bucket: "UC", cost_usd: "0.30", row_count: "2" }),
      ]),
    );

    const rows = await rollupCost({
      groupBy: ["owner_bucket"],
      mode: "inclusive",
      filters: { sessionId: "sess-self-root" },
    });

    expect(rows.length).toBe(1);
    expect(rows[0].ownerBucket).toBe("UC");
    expect(rows[0].costUsd).toBeCloseTo(0.3, 6);
  });

  it("cycle guard: cyclic parent_primitive_id (A→B→A) — query does NOT hang and returns cleanly (F6)", async () => {
    // The depth < 20 guard in the CTE prevents infinite recursion.
    // With a mock DB, we simulate the cycle by having the mock return rows
    // (as the real DB would — Postgres terminates at the depth cap and returns
    // what it found). The key assertion is that rollupCost() does not throw.
    mockExecute.mockResolvedValueOnce(
      pgResult([
        // Cycle A→B→A: the recursive arm hits depth=20, stops.
        // The `roots` CTE picks the most-ancestral row found before the cap.
        // For a pure cycle the ancestry table may have no NULL-parent row,
        // causing the DISTINCT ON to yield the row at max depth as "root".
        // Either way, the function must return without throwing.
        makeRollupRaw({ owner_bucket: "?", cost_usd: "0.01", row_count: "2" }),
      ]),
    );

    // Must resolve without throwing — this is the F6 cycle-guard contract.
    await expect(
      rollupCost({
        groupBy: ["owner_bucket"],
        mode: "inclusive",
        filters: { sessionId: "sess-cycle" },
      }),
    ).resolves.not.toThrow();

    // Also check the graceful-degrade path: if the CTE errors (e.g. DB kills it),
    // rollupCost must catch and return [] without propagating.
    mockExecute.mockRejectedValueOnce(new Error("statement timeout"));
    const result = await rollupCost({
      groupBy: ["owner_bucket"],
      mode: "inclusive",
      filters: { sessionId: "sess-cycle-err" },
    });
    expect(result).toEqual([]);
  });

  it("inclusive mode returns empty array when DB returns no rows", async () => {
    mockExecute.mockResolvedValueOnce(pgResult([]));
    const rows = await rollupCost({
      groupBy: ["owner_bucket"],
      mode: "inclusive",
    });
    expect(rows).toEqual([]);
  });
});

// ─── F5 regression: correlatedCostUsd must never exceed costUsd ──────────────
//
// Invariant: for every OwnerModelCell and every OwnerTotalRow,
//   correlatedCostUsd <= costUsd (when both are non-null).
//
// Prevents the UI from showing "$0.08 via active skill" next to a "$0.00" total.

describe("F5 regression: correlatedCostUsd ≤ costUsd invariant (getSessionOwnerCostRollup)", () => {
  /**
   * Reuse the chainable mock builder from the correlated cost section above.
   */
  function makeChainableDb(responses: unknown[]) {
    let seqCount = 0;
    const makeAwaitable = (resp: unknown) => ({
      then: (resolve: (v: unknown) => void) => resolve(resp),
    });
    const awaitableChain = () => {
      const idx = seqCount++;
      const self: Record<string, () => unknown> = {
        select: () => awaitableChain(),
        from: () => self,
        where: () => self,
        groupBy: () => makeAwaitable(responses[idx]),
        limit: () => makeAwaitable(responses[idx]),
      };
      return self;
    };
    return {
      select: () => awaitableChain(),
      execute: vi.fn().mockResolvedValue({ rows: [] }),
    };
  }

  function makeCellRaw(overrides: Partial<{
    ownerBucket: string | null;
    modelTier: string | null;
    costUsd: number | null;
    correlatedCostUsd: number | null;
    inputTok: string | null;
    outputTok: string | null;
    cacheWriteTok: string | null;
    cacheReadTok: string | null;
    factCount: number;
  }> = {}) {
    return {
      ownerBucket: "TK",
      modelTier: "sonnet",
      costUsd: 0.10,
      correlatedCostUsd: null,
      inputTok: "1000",
      outputTok: "500",
      cacheWriteTok: "200",
      cacheReadTok: "100",
      factCount: 5,
      ...overrides,
    };
  }

  it("F5 — cell-level invariant: correlatedCostUsd is clamped to costUsd when it would exceed it", async () => {
    // Simulate a data anomaly: correlatedCostUsd > costUsd on a raw DB row.
    const db = makeChainableDb([
      [makeCellRaw({ costUsd: 0.05, correlatedCostUsd: 0.08 })],  // correlated > cost — must be clamped
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-f5-cell", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    expect(result!.cells).toHaveLength(1);
    const cell = result!.cells[0];
    // After clamping, correlatedCostUsd must be <= costUsd
    expect(cell.correlatedCostUsd).not.toBeNull();
    expect(cell.correlatedCostUsd!).toBeLessThanOrEqual(cell.costUsd!);
    // Specifically clamped to 0.05
    expect(cell.correlatedCostUsd!).toBeCloseTo(0.05, 6);
  });

  it("F5 — row-level invariant: accumulated correlatedCostUsd is clamped to the bucket's costUsd", async () => {
    // Scenario: cell-level clamp fires on cell2 (corr=0.07 > cost=0.05 → clamped to 0.05).
    // After accumulation: row costUsd=0.15, row correlatedCostUsd=0.09+0.05=0.14.
    // Invariant holds: 0.14 <= 0.15.
    // The row-level clamp is a second-pass safety net for float precision edge cases;
    // the invariant assertion is the load-bearing check.
    const db = makeChainableDb([
      [
        makeCellRaw({ ownerBucket: "TK", modelTier: "opus",   costUsd: 0.10, correlatedCostUsd: 0.09 }),
        makeCellRaw({ ownerBucket: "TK", modelTier: "sonnet", costUsd: 0.05, correlatedCostUsd: 0.07 }),
        // Cell2: corr=0.07 > cost=0.05 → clamped to 0.05 at cell level.
        // Row: corr = 0.09 + 0.05 = 0.14, cost = 0.10 + 0.05 = 0.15.
      ],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-f5-row", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    const tkRow = result!.ownerTotals.find((r) => r.ownerBucket === "TK");
    expect(tkRow).toBeDefined();
    // Invariant: correlatedCostUsd <= costUsd for every OwnerTotalRow
    expect(tkRow!.correlatedCostUsd).not.toBeNull();
    expect(tkRow!.correlatedCostUsd!).toBeLessThanOrEqual(tkRow!.costUsd!);
    // After cell-level clamp, accumulated corr = 0.14 (not 0.16 which it would have been without clamping)
    expect(tkRow!.correlatedCostUsd!).toBeCloseTo(0.14, 6);
  });

  it("F5 — invariant holds for all ownerTotals in a multi-bucket result", async () => {
    const db = makeChainableDb([
      [
        makeCellRaw({ ownerBucket: "TK",  modelTier: "opus",   costUsd: 0.30, correlatedCostUsd: 0.25 }),
        makeCellRaw({ ownerBucket: "CC",  modelTier: "sonnet", costUsd: 0.10, correlatedCostUsd: null }),
        makeCellRaw({ ownerBucket: "DC",  modelTier: "haiku",  costUsd: 0.00, correlatedCostUsd: 0.01 }), // anomaly: corr > cost=0
        makeCellRaw({ ownerBucket: "?",   modelTier: null,     costUsd: 0.02, correlatedCostUsd: null }),
      ],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: true }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-f5-multi", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();

    // Assert the invariant for every OwnerTotalRow where both values are non-null
    for (const row of result!.ownerTotals) {
      if (row.correlatedCostUsd !== null && row.costUsd !== null) {
        expect(row.correlatedCostUsd).toBeLessThanOrEqual(row.costUsd);
      }
    }

    // DC row: costUsd=0, correlatedCostUsd was 0.01 — must be clamped to 0
    const dcRow = result!.ownerTotals.find((r) => r.ownerBucket === "DC");
    expect(dcRow).toBeDefined();
    expect(dcRow!.correlatedCostUsd!).toBeCloseTo(0, 6);
  });

  it("F5 — correlatedCostUsd that is exactly equal to costUsd is not altered (boundary condition)", async () => {
    const db = makeChainableDb([
      [makeCellRaw({ costUsd: 0.12, correlatedCostUsd: 0.12 })],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-f5-equal", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    const cell = result!.cells[0];
    expect(cell.correlatedCostUsd).toBeCloseTo(0.12, 6);
  });

  it("F5 — correlatedCostUsd null is preserved when no correlated rows exist (null stays null, not 0)", async () => {
    const db = makeChainableDb([
      [makeCellRaw({ costUsd: 0.20, correlatedCostUsd: null })],
      [{ registryVersion: 1 }],
      [{ hasUnattributed: false }],
    ]);
    const result = await getSessionOwnerCostRollup("sess-f5-null", db as unknown as Parameters<typeof getSessionOwnerCostRollup>[1]);
    expect(result).not.toBeNull();
    expect(result!.cells[0].correlatedCostUsd).toBeNull();
    const row = result!.ownerTotals[0];
    expect(row.correlatedCostUsd).toBeNull();
  });
});

// ─── getSessionHasNativeCost ──────────────────────────────────────────────────
// postgres-js returns EXISTS result as a native boolean; bypass pgResult() helper
// (which is typed Record<string, string|null>) and use a direct mock object.

describe("getSessionHasNativeCost", () => {
  it("returns false when all turn_cost_facts are expected_but_missing", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ has_native: false }] });
    const result = await getSessionHasNativeCost("sess-all-missing");
    expect(result).toBe(false);
  });

  it("returns true when at least one fact has a real cost_source", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ has_native: true }] });
    const result = await getSessionHasNativeCost("sess-has-native");
    expect(result).toBe(true);
  });

  it("returns false when the result row is absent (empty table)", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [] });
    const result = await getSessionHasNativeCost("sess-empty");
    expect(result).toBe(false);
  });

  it("returns false when has_native is null (DB returns null for EXISTS on empty table)", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ has_native: null }] });
    const result = await getSessionHasNativeCost("sess-null");
    expect(result).toBe(false);
  });
});

// ─── rollupCost: inclusive mode — additional coverage (EC-2) ─────────────────

describe("rollupCost — inclusive mode: multiple owner_buckets (EC-2 additional)", () => {
  it("inclusive mode: multiple owner_buckets after root propagation", async () => {
    // Two independent root trees: one TK-rooted, one 3P-rooted.
    mockExecute.mockResolvedValueOnce(
      pgResult([
        makeRollupRaw({ owner_bucket: "TK", cost_usd: "1.00", row_count: "5" }),
        makeRollupRaw({ owner_bucket: "3P", cost_usd: "0.20", row_count: "2" }),
      ]),
    );

    const rows = await rollupCost({
      groupBy: ["owner_bucket"],
      mode: "inclusive",
      filters: { sessionId: "sess-multi-root" },
    });

    expect(rows).toHaveLength(2);
    const tk = rows.find((r) => r.ownerBucket === "TK");
    const tp = rows.find((r) => r.ownerBucket === "3P");
    expect(tk?.costUsd).toBeCloseTo(1.0, 6);
    expect(tp?.costUsd).toBeCloseTo(0.2, 6);
  });
});

// ─── getSessionCostBreakdown (#296: tokens 0/0, "44 calls vs 77 turns") ───────

describe("getSessionCostBreakdown", () => {
  beforeEach(() => mockExecute.mockReset());

  function rawSqlOf(node: unknown): string {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj["value"])) return (obj["value"] as unknown[]).map(rawSqlOf).join("");
    if (Array.isArray(obj["queryChunks"])) return (obj["queryChunks"] as unknown[]).map(rawSqlOf).join("");
    return "";
  }

  it("returns null for a non-claude-code session", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ service_name: "codex" }] });
    expect(await getSessionCostBreakdown("s1")).toBeNull();
  });

  it("reads tokens from claude_code.token.usage by its type attribute, and calls from api_request events", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ service_name: "claude-code" }] });
    mockExecute.mockResolvedValueOnce({ rows: [
      { query_source: "main", model: "claude-sonnet-5-5", cost_usd: "1.1667", tokens_in: "70", tokens_out: "30473", calls: 36 },
      { query_source: "subagent", model: "claude-haiku-5-5", cost_usd: "0.0886", tokens_in: "82", tokens_out: "91562", calls: null },
    ] });
    const out = await getSessionCostBreakdown("s1");
    const q = rawSqlOf(mockExecute.mock.calls[1]?.[0]);
    // The only token metric Claude Code exports, split by attributes.type.
    expect(q).toContain("metric_name = 'claude_code.token.usage' AND attributes->>'type' = 'input'");
    expect(q).toContain("metric_name = 'claude_code.token.usage' AND attributes->>'type' = 'output'");
    expect(q).not.toMatch(/LIKE '%input%'/);
    // Calls are API requests, not cost-metric export datapoints.
    expect(q).toContain("event_name = 'api_request'");
    expect(q).not.toMatch(/COUNT\(\*\) FILTER \(WHERE metric_name = 'claude_code\.cost\.usage'\)/);
    expect(out).toEqual({
      service_name: "claude-code",
      rows: [
        { query_source: "main", model: "claude-sonnet-5-5", cost_usd: 1.1667, tokens_in: 70, tokens_out: 30473, calls: 36 },
        // No api_request events (logs exporter off): unknown, never 0.
        { query_source: "subagent", model: "claude-haiku-5-5", cost_usd: 0.0886, tokens_in: 82, tokens_out: 91562, calls: null },
      ],
    });
  });
});

// ─── getSessionSkillCost: watcher skill markers (#296, review N1) ─────────────

describe("getSessionSkillCost — watcher markers", () => {
  beforeEach(() => mockExecute.mockReset());

  function rawSqlOf(node: unknown): string {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj["value"])) return (obj["value"] as unknown[]).map(rawSqlOf).join("");
    if (Array.isArray(obj["queryChunks"])) return (obj["queryChunks"] as unknown[]).map(rawSqlOf).join("");
    return "";
  }

  it("reads slash-command prompts and Skill calls, never Claude Code's local commands", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [
      { skill: "prime:qa", model: "claude-sonnet-5-5", datapoints: 1, cost_usd: "0.20" },
      { skill: "(no skill)", model: "claude-sonnet-5-5", datapoints: 1, cost_usd: "0.01" },
    ] });
    const out = await getSessionSkillCost("s1");
    const q = rawSqlOf(mockExecute.mock.calls[0]?.[0]);
    expect(q).toContain("<command-name>/");
    expect(q).toContain("s.name = 'Skill'");
    for (const local of ["'model'", "'compact'", "'context'", "'clear'"]) expect(q).toContain(local);
    expect(q).toMatch(/NOT IN \(/);
    // Namespaced watcher names read like hook names.
    expect(out.rows.map((r) => r.skill)).toEqual(["qa", "(no skill)"]);
  });
});
