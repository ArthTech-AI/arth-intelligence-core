/**
 * Tests for queries-hub-stats.ts
 *
 * Validates that costToday is read from the metrics table
 * (claude_code.cost.usage), not sessions_v1.total_cost.
 *
 * Uses a mock DB to avoid a live Postgres dependency.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mock ./db ────────────────────────────────────────────────────────────────

const mockExecute = vi.fn();

vi.mock("../db", () => ({
  getDb: () => ({ execute: mockExecute }),
}));

// ─── Import after mocks ───────────────────────────────────────────────────────

const { getHubStats } = await import("../queries-hub-stats");

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Wire up the five parallel query results in Promise.all order:
 *  [sessionRow, costRow, activeRunRow, calibrateRow, failuresRow] */
function mockStats({
  sessionsToday = "0",
  hasLive = false,
  liveSessions = "0",
  costToday = "0",
  activeRuns = "0",
  calibratedProjects = "0",
  freshestEndedAt = null as string | null,
  failures = "0",
} = {}) {
  // Each db.execute() call resolves to an array of rows.
  mockExecute
    .mockResolvedValueOnce([{ sessions_today: sessionsToday, has_live: hasLive, live_sessions: liveSessions }]) // (1) sessions
    .mockResolvedValueOnce([{ cost_today: costToday }])                               // (2) metrics cost
    .mockResolvedValueOnce([{ cnt: activeRuns }])                                     // (3) active runs
    .mockResolvedValueOnce([{ calibrated_projects: calibratedProjects, freshest_ended_at: freshestEndedAt }])   // (4) calibrate
    .mockResolvedValueOnce([{ failures }]);                                           // (5) failures 24h
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── getHubStats ──────────────────────────────────────────────────────────────

describe("getHubStats", () => {
  it("returns zero-valued ZERO_STATS on DB error (resilient)", async () => {
    mockExecute.mockRejectedValueOnce(new Error("connection refused"));
    const stats = await getHubStats();
    expect(stats.sessionsToday).toBe(0);
    expect(stats.costToday).toBe(0);
    expect(stats.activeRunsCount).toBe(0);
    expect(stats.calibratedProjects).toBe(0);
    expect(stats.hasLiveSessions).toBe(false);
    expect(stats.freshestCalibrateAge).toBeNull();
  });

  it("returns sessionsToday from sessions_v1 count", async () => {
    mockStats({ sessionsToday: "62" });
    const stats = await getHubStats();
    expect(stats.sessionsToday).toBe(62);
  });

  it("reads costToday from metrics table (not sessions_v1.total_cost)", async () => {
    // Simulate a native-OTel session with $200.89 in metrics, $0 in sessions_v1
    mockStats({ costToday: "200.89", sessionsToday: "1" });
    const stats = await getHubStats();
    // Must reflect native metric cost, not sessions_v1 total_cost ($0)
    expect(stats.costToday).toBeCloseTo(200.89, 2);
  });

  it("costToday > 0 when a metrics row exists for today", async () => {
    mockStats({ costToday: "3.14" });
    const stats = await getHubStats();
    expect(stats.costToday).toBeGreaterThan(0);
  });

  it("hasLiveSessions is true when DB returns true", async () => {
    mockStats({ hasLive: true });
    const stats = await getHubStats();
    expect(stats.hasLiveSessions).toBe(true);
  });

  it("hasLiveSessions handles string 'true' from some drivers", async () => {
    mockStats({ hasLive: "true" as unknown as boolean });
    const stats = await getHubStats();
    expect(stats.hasLiveSessions).toBe(true);
  });

  it("returns activeRunsCount", async () => {
    mockStats({ activeRuns: "3" });
    const stats = await getHubStats();
    expect(stats.activeRunsCount).toBe(3);
  });

  it("returns calibratedProjects and freshestCalibrateAge", async () => {
    mockStats({
      calibratedProjects: "2",
      freshestEndedAt: "2026-07-05T01:00:00.000Z",
    });
    const stats = await getHubStats();
    expect(stats.calibratedProjects).toBe(2);
    expect(stats.freshestCalibrateAge).toBe("2026-07-05T01:00:00.000Z");
  });

  it("freshestCalibrateAge is null when no calibrate runs", async () => {
    mockStats({ calibratedProjects: "0", freshestEndedAt: null });
    const stats = await getHubStats();
    expect(stats.freshestCalibrateAge).toBeNull();
  });

  it("returns liveSessionsCount from the ended_at IS NULL filter", async () => {
    mockStats({ liveSessions: "2", hasLive: true });
    const stats = await getHubStats();
    expect(stats.liveSessionsCount).toBe(2);
  });

  it("returns failures24h from errored sessions + failed runs", async () => {
    mockStats({ failures: "3" });
    const stats = await getHubStats();
    expect(stats.failures24h).toBe(3);
  });

  it("failures24h is 0 when the failures query rejects (per-stat resilience)", async () => {
    mockExecute
      .mockResolvedValueOnce([{ sessions_today: "5", has_live: false, live_sessions: "0" }])
      .mockResolvedValueOnce([{ cost_today: "1.23" }])
      .mockResolvedValueOnce([{ cnt: "0" }])
      .mockResolvedValueOnce([{ calibrated_projects: "0", freshest_ended_at: null }])
      .mockRejectedValueOnce(new Error("relation missing"));
    const stats = await getHubStats();
    expect(stats.failures24h).toBe(0);
    expect(stats.sessionsToday).toBe(5); // other stats survive
  });
});
