/**
 * Tests for queries-activity.ts
 *
 * Validates ActivityEvent mapping: id, kind, text, href, ts construction from
 * raw DB rows. Uses a mock DB to avoid a live Postgres dependency.
 *
 * Does NOT test SQL correctness — that's an integration concern. Tests focus on:
 *   - event kind routing (session_started, session_ended, run_created,
 *     run_phase_done, calibrate_done)
 *   - href construction rules (/sessions/{id} vs /runs/{id})
 *   - graceful [] return on DB error
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mock ./db ────────────────────────────────────────────────────────────────

const mockExecute = vi.fn();

vi.mock("../db", () => ({
  getDb: () => ({ execute: mockExecute }),
}));

// ─── Import after mocks ───────────────────────────────────────────────────────

const { getRecentActivity } = await import("../queries-activity");

// ─── Helpers ──────────────────────────────────────────────────────────────────

type ActivityRow = {
  event_id: string;
  kind: string;
  ref_id: string;
  run_id: string | null;
  ts_iso: string | null;
  label: string;
};

function makeRow(overrides: Partial<ActivityRow> = {}): ActivityRow {
  return {
    event_id: "evt-001",
    kind: "session_started",
    ref_id: "sess-abc",
    run_id: null,
    ts_iso: "2024-01-15T10:30:00+00",
    label: "Session started",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── getRecentActivity ────────────────────────────────────────────────────────

describe("getRecentActivity", () => {
  it("returns [] when the DB returns no rows", async () => {
    mockExecute.mockResolvedValueOnce([]);
    const events = await getRecentActivity();
    expect(events).toEqual([]);
  });

  it("returns [] on DB error (resilient)", async () => {
    mockExecute.mockRejectedValueOnce(new Error("connection refused"));
    const events = await getRecentActivity();
    expect(events).toEqual([]);
  });

  it("maps session_started → href /sessions/{ref_id}", async () => {
    mockExecute.mockResolvedValueOnce([
      makeRow({ event_id: "sv-1", kind: "session_started", ref_id: "sess-xyz", run_id: null }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.id).toBe("sv-1");
    expect(ev.kind).toBe("session_started");
    expect(ev.href).toBe("/sessions/sess-xyz");
    expect(ev.text).toBe("Session started");
  });

  it("maps session_ended → href /sessions/{ref_id}", async () => {
    mockExecute.mockResolvedValueOnce([
      makeRow({
        event_id: "sv-2_end",
        kind: "session_ended",
        ref_id: "sess-xyz",
        run_id: null,
        label: "Session ended",
      }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.kind).toBe("session_ended");
    expect(ev.href).toBe("/sessions/sess-xyz");
  });

  it("maps run_created → href /runs/{run_id}", async () => {
    mockExecute.mockResolvedValueOnce([
      makeRow({
        event_id: "run-111",
        kind: "run_created",
        ref_id: "run-111",
        run_id: "run-111",
        label: "Fix auth bug",
      }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.kind).toBe("run_created");
    expect(ev.href).toBe("/runs/run-111");
    expect(ev.text).toBe("Fix auth bug");
  });

  it("maps calibrate_done → href /runs/{run_id}", async () => {
    mockExecute.mockResolvedValueOnce([
      makeRow({
        event_id: "run-cal-1",
        kind: "calibrate_done",
        ref_id: "run-cal-1",
        run_id: "run-cal-1",
        label: "Calibrate project",
      }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.kind).toBe("calibrate_done");
    expect(ev.href).toBe("/runs/run-cal-1");
  });

  it("maps run_phase_done → href /runs/{run_id} (not ref_id)", async () => {
    mockExecute.mockResolvedValueOnce([
      makeRow({
        event_id: "phase-abc",
        kind: "run_phase_done",
        ref_id: "run-999",     // ref_id = run_id for phases
        run_id: "run-999",
        label: "implement phase done",
      }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.kind).toBe("run_phase_done");
    expect(ev.href).toBe("/runs/run-999");
    expect(ev.text).toBe("implement phase done");
  });

  it("uses ref_id as fallback when run_id is null on a run-like event", async () => {
    // Edge case: run_id null but kind is run_created (shouldn't happen but defensive)
    mockExecute.mockResolvedValueOnce([
      makeRow({ kind: "run_created", ref_id: "run-fallback", run_id: null }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.href).toBe("/runs/run-fallback");
  });

  it("sets ts from ts_iso; uses epoch fallback when null", async () => {
    mockExecute.mockResolvedValueOnce([
      makeRow({ ts_iso: null }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.ts).toBe(new Date(0).toISOString());
  });

  it("preserves ts_iso when present (canonicalized to UTC ISO, same instant)", async () => {
    const ts = "2024-06-01T12:00:00+00";
    mockExecute.mockResolvedValueOnce([makeRow({ ts_iso: ts })]);
    const [ev] = await getRecentActivity();
    expect(ev.ts).toBe("2024-06-01T12:00:00.000Z");
  });

  it("returns up to 8 events (SQL-limited; TypeScript passthrough)", async () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      makeRow({ event_id: `evt-${i}`, ref_id: `sess-${i}` }),
    );
    mockExecute.mockResolvedValueOnce(rows);
    const events = await getRecentActivity();
    expect(events).toHaveLength(8);
  });

  it("encodes special characters in ref_id for href", async () => {
    mockExecute.mockResolvedValueOnce([
      makeRow({ event_id: "ev-sp", kind: "session_started", ref_id: "sess with spaces" }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.href).toBe("/sessions/sess%20with%20spaces");
  });

  it("renders project-name label from DB (e.g. 'arth · #992fd53f')", async () => {
    // SQL now JOINs projects — label arrives pre-formatted from the DB.
    mockExecute.mockResolvedValueOnce([
      makeRow({
        event_id: "sv-proj",
        kind: "session_started",
        ref_id: "992fd53f-a2ad-4eb6-8232-2b52da9cd19c",
        label: "arth · #992fd53f",
      }),
    ]);
    const [ev] = await getRecentActivity();
    expect(ev.text).toBe("arth · #992fd53f");
    expect(ev.href).toBe("/sessions/992fd53f-a2ad-4eb6-8232-2b52da9cd19c");
  });
});
