/**
 * scorer.test.ts — unit tests for intelligence/scorer.ts
 *
 * Coverage targets:
 *   - Quality score formula: 3-factor (60/20/20) and 2-factor (75/25) weights
 *   - Gate sentinel (-1) on first insert when gatesTotal=0
 *   - Gate pass rate transitions: sentinel→real, real→rolling average, no-gates preserve
 *   - Running average for cost and duration
 *   - getTaskTypeScores secondary sort (quality desc, cost asc on tie)
 *   - getBestToolForTask: minRuns filter, null on insufficient data, custom threshold
 *
 * All tests use a lightweight drizzle mock — no live DB required.
 */

import { describe, it, expect, vi } from "vitest";
import {
  recordTaskOutcome,
  getTaskTypeScores,
  getBestToolForTask,
  getToolScores,
  type TaskOutcome,
} from "../intelligence/scorer.js";
import type { EngineDb } from "../state/db.js";

// ─── Mock factory ─────────────────────────────────────────────────────────────

/**
 * Build a minimal drizzle mock that covers the chaining patterns used in scorer.ts:
 *   select().from().where()             — resolves to selectRows
 *   select().from().where().orderBy()   — resolves to selectRows
 *   insert().values()                   — resolves to undefined
 *   update().set().where()              — resolves to undefined
 */
function makeDb(selectRows: Record<string, unknown>[] = []) {
  const orderByMock = vi.fn().mockResolvedValue(selectRows);

  const whereMock = vi.fn().mockImplementation(() => {
    // Must be awaitable (for destructuring `const [row] = await ...`)
    // AND have .orderBy() for getToolScores / getTaskTypeScores.
    const p = Promise.resolve(selectRows) as Promise<Record<string, unknown>[]> & {
      orderBy: typeof orderByMock;
    };
    p.orderBy = orderByMock;
    return p;
  });

  const fromMock = vi.fn().mockReturnValue({ where: whereMock });
  const selectMock = vi.fn().mockReturnValue({ from: fromMock });

  const valuesMock = vi.fn().mockResolvedValue(undefined);
  const insertMock = vi.fn().mockReturnValue({ values: valuesMock });

  const updateWhereMock = vi.fn().mockResolvedValue(undefined);
  const setMock = vi.fn().mockReturnValue({ where: updateWhereMock });
  const updateMock = vi.fn().mockReturnValue({ set: setMock });

  const db = {
    select: selectMock,
    insert: insertMock,
    update: updateMock,
  } as unknown as EngineDb;

  return {
    db,
    mocks: {
      selectMock,
      fromMock,
      whereMock,
      orderByMock,
      insertMock,
      valuesMock,
      updateMock,
      setMock,
      updateWhereMock,
    },
  };
}

/** Build a toolScores row as the DB would return it */
function makeExistingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    tool: "claude-code",
    taskType: "implementation",
    projectId: "proj-1",
    successCount: 5,
    failCount: 1,
    revertCount: 0,
    avgCostUsd: 0.10,
    avgDurationSecs: 120,
    qualityScore: 0.85,
    gatePassRate: 0.8,
    totalRuns: 6,
    lastUsed: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** Base task outcome used across most tests */
const baseOutcome: TaskOutcome = {
  tool: "claude-code",
  taskType: "implementation",
  projectId: "proj-1",
  success: true,
  reverted: false,
  costUsd: 0.05,
  durationSecs: 60,
  gatesPassed: 3,
  gatesTotal: 3,
};

// ─── Quality Score Math ───────────────────────────────────────────────────────

describe("quality score formula (3-factor: 60/20/20)", () => {
  it("perfect score: full success, no reverts, all gates passed → 1.0", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: true,
      reverted: false,
      gatesPassed: 3,
      gatesTotal: 3,
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    // successRate=1, revertRate=0, gatePassRate=1: 0.6*1 + 0.2*1 + 0.2*1 = 1.0
    expect(inserted.qualityScore).toBeCloseTo(1.0, 5);
  });

  it("all failed: no success, full reverts, no gates passed → 0.0", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: false,
      reverted: true,
      gatesPassed: 0,
      gatesTotal: 3,
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    // successRate=0, revertRate=1, gatePassRate=0: 0.6*0 + 0.2*0 + 0.2*0 = 0.0
    expect(inserted.qualityScore).toBeCloseTo(0.0, 5);
  });

  it("partial success with mixed gates: weights applied correctly", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: true,
      reverted: false,
      gatesPassed: 2,
      gatesTotal: 4,
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    // successRate=1, revertRate=0, gatePassRate=0.5
    // 0.6*1 + 0.2*1 + 0.2*0.5 = 0.6 + 0.2 + 0.1 = 0.9
    expect(inserted.qualityScore).toBeCloseTo(0.9, 5);
  });

  it("failed with gates: correct weight distribution", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: false,
      reverted: false,
      gatesPassed: 2,
      gatesTotal: 2,
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    // successRate=0, revertRate=0, gatePassRate=1
    // 0.6*0 + 0.2*1 + 0.2*1 = 0.0 + 0.2 + 0.2 = 0.4
    expect(inserted.qualityScore).toBeCloseTo(0.4, 5);
  });
});

describe("quality score formula (2-factor: 75/25) — gatesTotal=0 path", () => {
  it("first insert with gatesTotal=0: uses 75/25 formula, sets gatePassRate=-1", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      gatesPassed: 0,
      gatesTotal: 0,
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    // gatePassRate sentinel = -1
    expect(inserted.gatePassRate).toBe(-1);
    // successRate=1, revertRate=0: 0.75*1 + 0.25*1 = 1.0
    expect(inserted.qualityScore).toBeCloseTo(1.0, 5);
  });

  it("2-factor: failed + reverted + no gates → 0.0", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: false,
      reverted: true,
      gatesPassed: 0,
      gatesTotal: 0,
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    // successRate=0, revertRate=1: 0.75*0 + 0.25*0 = 0.0
    expect(inserted.qualityScore).toBeCloseTo(0.0, 5);
  });

  it("2-factor: success without reverts → 0.75 (only success weight)", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: true,
      reverted: false,
      gatesPassed: 0,
      gatesTotal: 0,
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    // 0.75*1 + 0.25*1 = 1.0 (no revert means revertRate=0, so 1-0=1)
    expect(inserted.qualityScore).toBeCloseTo(1.0, 5);
  });
});

// ─── First Insert (no existing row) ──────────────────────────────────────────

describe("recordTaskOutcome — insert path (first run)", () => {
  it("inserts a new row on the first outcome", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, baseOutcome);

    expect(mocks.insertMock).toHaveBeenCalledTimes(1);
    expect(mocks.valuesMock).toHaveBeenCalledTimes(1);
    expect(mocks.updateMock).not.toHaveBeenCalled();
  });

  it("initial row has totalRuns=1, successCount=1, failCount=0, revertCount=0", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, { ...baseOutcome, success: true, reverted: false });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    expect(inserted.totalRuns).toBe(1);
    expect(inserted.successCount).toBe(1);
    expect(inserted.failCount).toBe(0);
    expect(inserted.revertCount).toBe(0);
  });

  it("initial fail: failCount=1, successCount=0", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, { ...baseOutcome, success: false, reverted: false });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    expect(inserted.successCount).toBe(0);
    expect(inserted.failCount).toBe(1);
  });

  it("initial revert: revertCount=1", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, { ...baseOutcome, reverted: true });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    expect(inserted.revertCount).toBe(1);
  });

  it("sets avgCostUsd and avgDurationSecs to the first outcome's values", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, { ...baseOutcome, costUsd: 0.25, durationSecs: 300 });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    expect(inserted.avgCostUsd).toBeCloseTo(0.25, 5);
    expect(inserted.avgDurationSecs).toBeCloseTo(300, 5);
  });

  it("uses provided tool, taskType, and projectId", async () => {
    const { db, mocks } = makeDb([]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      tool: "cursor",
      taskType: "testing",
      projectId: "proj-abc",
    });

    const inserted = mocks.valuesMock.mock.calls[0][0];
    expect(inserted.tool).toBe("cursor");
    expect(inserted.taskType).toBe("testing");
    expect(inserted.projectId).toBe("proj-abc");
  });

  it("sets projectId to null when omitted", async () => {
    const { db, mocks } = makeDb([]);

    const { projectId: _, ...noProject } = baseOutcome;
    await recordTaskOutcome(db, noProject);

    const inserted = mocks.valuesMock.mock.calls[0][0];
    expect(inserted.projectId).toBeNull();
  });
});

// ─── Update Path (existing row) ───────────────────────────────────────────────

describe("recordTaskOutcome — update path (existing row)", () => {
  it("calls update (not insert) when a row exists", async () => {
    const { db, mocks } = makeDb([makeExistingRow()]);

    await recordTaskOutcome(db, baseOutcome);

    expect(mocks.updateMock).toHaveBeenCalledTimes(1);
    expect(mocks.setMock).toHaveBeenCalledTimes(1);
    expect(mocks.insertMock).not.toHaveBeenCalled();
  });

  it("increments totalRuns by 1", async () => {
    const existing = makeExistingRow({ totalRuns: 6 });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, baseOutcome);

    const set = mocks.setMock.mock.calls[0][0];
    expect(set.totalRuns).toBe(7);
  });

  it("running average: cost averaged over all runs", async () => {
    // existing: 6 runs avg $0.10, new run: $0.22
    const existing = makeExistingRow({ totalRuns: 6, avgCostUsd: 0.10 });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, { ...baseOutcome, costUsd: 0.22 });

    const set = mocks.setMock.mock.calls[0][0];
    const expected = (0.10 * 6 + 0.22) / 7;
    expect(set.avgCostUsd).toBeCloseTo(expected, 5);
  });

  it("running average: duration averaged over all runs", async () => {
    // existing: 4 runs avg 200s, new run: 100s
    const existing = makeExistingRow({ totalRuns: 4, avgDurationSecs: 200 });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, { ...baseOutcome, durationSecs: 100 });

    const set = mocks.setMock.mock.calls[0][0];
    const expected = (200 * 4 + 100) / 5;
    expect(set.avgDurationSecs).toBeCloseTo(expected, 5);
  });

  it("gate pass rate: running average when existing has gates (gatePassRate>=0)", async () => {
    // existing: 4 runs, gatePassRate=0.8; new run: 2/4 gates = 0.5
    const existing = makeExistingRow({ totalRuns: 4, gatePassRate: 0.8 });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, { ...baseOutcome, gatesPassed: 2, gatesTotal: 4 });

    const set = mocks.setMock.mock.calls[0][0];
    const expected = (0.8 * 4 + 0.5) / 5;
    expect(set.gatePassRate).toBeCloseTo(expected, 5);
  });

  it("gate pass rate: sentinel→real when existing row had no gates (-1) but new run has gates", async () => {
    // existing: gatePassRate=-1 (no gates previously); new run: 3/3 = 1.0
    const existing = makeExistingRow({ totalRuns: 3, gatePassRate: -1 });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, { ...baseOutcome, gatesPassed: 3, gatesTotal: 3 });

    const set = mocks.setMock.mock.calls[0][0];
    // Uses new run's rate directly (first introduction of gates)
    expect(set.gatePassRate).toBeCloseTo(1.0, 5);
  });

  it("gate pass rate: preserved when new run has gatesTotal=0", async () => {
    // existing: gatePassRate=0.75; new run has no gates
    const existing = makeExistingRow({ totalRuns: 4, gatePassRate: 0.75 });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, { ...baseOutcome, gatesPassed: 0, gatesTotal: 0 });

    const set = mocks.setMock.mock.calls[0][0];
    // gatePassRate stays at 0.75 (preserved)
    expect(set.gatePassRate).toBeCloseTo(0.75, 5);
  });

  it("update quality score uses 3-factor when gatePassRate >= 0", async () => {
    // All success, no reverts, 1 new run with all gates
    const existing = makeExistingRow({
      totalRuns: 1,
      successCount: 1,
      failCount: 0,
      revertCount: 0,
      gatePassRate: 1.0,
    });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: true,
      reverted: false,
      gatesPassed: 2,
      gatesTotal: 2,
    });

    const set = mocks.setMock.mock.calls[0][0];
    // After update: 2 runs, 2 success, 0 reverts, gatePassRate=(1.0*1+1.0)/2=1.0
    // qualityScore = 1.0*0.6 + 1.0*0.2 + 1.0*0.2 = 1.0
    expect(set.qualityScore).toBeCloseTo(1.0, 5);
  });

  it("update quality score uses 2-factor when gatePassRate stays -1", async () => {
    // Existing had no gates, new run also has no gates
    const existing = makeExistingRow({
      totalRuns: 2,
      successCount: 2,
      failCount: 0,
      revertCount: 0,
      gatePassRate: -1,
    });
    const { db, mocks } = makeDb([existing]);

    await recordTaskOutcome(db, {
      ...baseOutcome,
      success: true,
      reverted: false,
      gatesPassed: 0,
      gatesTotal: 0,
    });

    const set = mocks.setMock.mock.calls[0][0];
    // gatePassRate still -1 → 2-factor: successRate=1, revertRate=0
    // 0.75*1 + 0.25*1 = 1.0
    expect(set.gatePassRate).toBe(-1);
    expect(set.qualityScore).toBeCloseTo(1.0, 5);
  });
});

// ─── getTaskTypeScores secondary sort ─────────────────────────────────────────

describe("getTaskTypeScores secondary sort", () => {
  it("sorts by quality desc primarily", async () => {
    const rows = [
      makeExistingRow({ tool: "cursor", qualityScore: 0.9, avgCostUsd: 0.20 }),
      makeExistingRow({ tool: "claude-code", qualityScore: 0.95, avgCostUsd: 0.50 }),
      makeExistingRow({ tool: "codex-cli", qualityScore: 0.7, avgCostUsd: 0.05 }),
    ];
    const { db } = makeDb(rows);

    const result = await getTaskTypeScores(db, "implementation");

    expect(result[0].tool).toBe("claude-code");
    expect(result[1].tool).toBe("cursor");
    expect(result[2].tool).toBe("codex-cli");
  });

  it("quality tied: cheaper tool ranks first", async () => {
    const rows = [
      makeExistingRow({ tool: "claude-code", qualityScore: 0.8, avgCostUsd: 0.50 }),
      makeExistingRow({ tool: "cursor", qualityScore: 0.8, avgCostUsd: 0.20 }),
      makeExistingRow({ tool: "codex-cli", qualityScore: 0.8, avgCostUsd: 0.05 }),
    ];
    const { db } = makeDb(rows);

    const result = await getTaskTypeScores(db, "planning");

    expect(result[0].tool).toBe("codex-cli");   // cheapest
    expect(result[1].tool).toBe("cursor");
    expect(result[2].tool).toBe("claude-code");  // most expensive
  });

  it("quality within 0.001 tolerance is considered tied", async () => {
    const rows = [
      makeExistingRow({ tool: "tool-a", qualityScore: 0.8000, avgCostUsd: 1.0 }),
      makeExistingRow({ tool: "tool-b", qualityScore: 0.8005, avgCostUsd: 0.1 }), // diff < 0.001 from a
    ];
    const { db } = makeDb(rows);

    const result = await getTaskTypeScores(db, "testing");
    // 0.8005 - 0.8000 = 0.0005 < 0.001 → treated as tied → cheaper (tool-b) wins
    expect(result[0].tool).toBe("tool-b");
  });

  it("quality diff > 0.001 is NOT a tie — higher quality wins regardless of cost", async () => {
    const rows = [
      makeExistingRow({ tool: "expensive-good", qualityScore: 0.95, avgCostUsd: 5.0 }),
      makeExistingRow({ tool: "cheap-ok", qualityScore: 0.80, avgCostUsd: 0.01 }),
    ];
    const { db } = makeDb(rows);

    const result = await getTaskTypeScores(db, "code-review");
    expect(result[0].tool).toBe("expensive-good");
  });

  it("returns empty array when no scores exist", async () => {
    const { db } = makeDb([]);

    const result = await getTaskTypeScores(db, "research");
    expect(result).toHaveLength(0);
  });
});

// ─── getToolScores ────────────────────────────────────────────────────────────

describe("getToolScores", () => {
  it("returns rows sorted by qualityScore desc (from DB)", async () => {
    const rows = [
      makeExistingRow({ taskType: "planning", qualityScore: 0.9 }),
      makeExistingRow({ taskType: "testing", qualityScore: 0.7 }),
    ];
    const { db } = makeDb(rows);

    const result = await getToolScores(db, "claude-code");
    expect(result).toEqual(rows);
  });

  it("returns empty array when tool has no scores", async () => {
    const { db } = makeDb([]);

    const result = await getToolScores(db, "kiro");
    expect(result).toHaveLength(0);
  });
});

// ─── getBestToolForTask ───────────────────────────────────────────────────────

describe("getBestToolForTask", () => {
  it("returns null when no tools meet the minRuns threshold", async () => {
    const rows = [
      makeExistingRow({ tool: "cursor", qualityScore: 0.9, totalRuns: 2 }),
      makeExistingRow({ tool: "claude-code", qualityScore: 0.8, totalRuns: 1 }),
    ];
    const { db } = makeDb(rows);

    const result = await getBestToolForTask(db, "implementation", "proj-1", 3);
    expect(result).toBeNull();
  });

  it("returns the highest-quality tool that meets minRuns", async () => {
    const rows = [
      makeExistingRow({ tool: "claude-code", qualityScore: 0.9, totalRuns: 5 }),
      makeExistingRow({ tool: "cursor", qualityScore: 0.7, totalRuns: 5 }),
    ];
    const { db } = makeDb(rows);

    const result = await getBestToolForTask(db, "implementation", "proj-1", 3);
    expect(result?.tool).toBe("claude-code");
  });

  it("skips tools below minRuns even if they have highest quality", async () => {
    const rows = [
      makeExistingRow({ tool: "perfect-tool", qualityScore: 1.0, totalRuns: 1 }), // below threshold
      makeExistingRow({ tool: "qualified-tool", qualityScore: 0.7, totalRuns: 5 }),
    ];
    const { db } = makeDb(rows);

    const result = await getBestToolForTask(db, "planning", "proj-1", 3);
    expect(result?.tool).toBe("qualified-tool");
  });

  it("uses default minRuns=3 when not specified", async () => {
    const rows = [
      makeExistingRow({ tool: "tool-a", qualityScore: 0.9, totalRuns: 3 }), // exactly at threshold
    ];
    const { db } = makeDb(rows);

    const result = await getBestToolForTask(db, "testing", "proj-1");
    expect(result?.tool).toBe("tool-a");
  });

  it("returns null when scores are empty", async () => {
    const { db } = makeDb([]);

    const result = await getBestToolForTask(db, "research", "proj-1");
    expect(result).toBeNull();
  });

  it("respects custom minRuns threshold", async () => {
    const rows = [
      makeExistingRow({ tool: "rarely-used", qualityScore: 0.95, totalRuns: 2 }),
    ];
    const { db } = makeDb(rows);

    // With minRuns=2 it qualifies; with minRuns=3 it does not
    const qualified = await getBestToolForTask(db, "pr-creation", "proj-1", 2);
    expect(qualified?.tool).toBe("rarely-used");

    const { db: db2 } = makeDb(rows);
    const disqualified = await getBestToolForTask(db2, "pr-creation", "proj-1", 3);
    expect(disqualified).toBeNull();
  });
});
