/**
 * sessions-shared — lifecycle classification + idle gap computation (M3.1 / #53).
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  classifySegmentLifecycle,
  computeIdleGapMs,
  describeBoundaryReason,
  describeLifecycle,
  type SessionSegmentRow,
} from "../sessions-shared";

afterEach(() => {
  vi.useRealTimers();
});

function makeSeg(overrides: Partial<SessionSegmentRow>): SessionSegmentRow {
  return {
    id: "seg-1",
    sessionId: "sess-1",
    projectId: null,
    segmentIdx: 0,
    startedAt: new Date(),
    endedAt: null,
    lastActivityAt: new Date(),
    boundaryReason: "session_start",
    spanCount: 0,
    traceIdsCsv: null,
    costUsd: 0,
    durationMs: null,
    dominantSkill: null,
    manualOverride: 0,
    segmentationSource: "live",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as SessionSegmentRow;
}

describe("classifySegmentLifecycle", () => {
  it("returns 'ended' when endedAt is set", () => {
    const seg = makeSeg({ endedAt: new Date() });
    expect(classifySegmentLifecycle(seg)).toBe("ended");
  });

  it("returns 'live' when last activity within 60s", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T12:00:00Z"));
    const seg = makeSeg({
      endedAt: null,
      lastActivityAt: new Date("2026-04-27T11:59:30Z"), // 30s ago
    });
    expect(classifySegmentLifecycle(seg)).toBe("live");
  });

  it("returns 'idle' when last activity within idle threshold but past live window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T12:00:00Z"));
    const seg = makeSeg({
      endedAt: null,
      lastActivityAt: new Date("2026-04-27T11:55:00Z"), // 5 min ago
    });
    expect(classifySegmentLifecycle(seg)).toBe("idle");
  });

  it("returns 'stale-crashed' when last activity past idle threshold", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T12:00:00Z"));
    const seg = makeSeg({
      endedAt: null,
      lastActivityAt: new Date("2026-04-27T11:30:00Z"), // 30 min ago
    });
    expect(classifySegmentLifecycle(seg)).toBe("stale-crashed");
  });
});

describe("computeIdleGapMs", () => {
  it("returns the ms gap between prev.endedAt and next.startedAt", () => {
    const prev = makeSeg({
      endedAt: new Date("2026-04-27T12:00:00Z"),
    });
    const next = makeSeg({
      segmentIdx: 1,
      startedAt: new Date("2026-04-27T12:18:00Z"), // +18 min
    });
    expect(computeIdleGapMs(prev, next)).toBe(18 * 60 * 1000);
  });

  it("returns null when prev segment is still open", () => {
    const prev = makeSeg({ endedAt: null });
    const next = makeSeg({ segmentIdx: 1, startedAt: new Date() });
    expect(computeIdleGapMs(prev, next)).toBeNull();
  });

  it("returns null when next.startedAt is before prev.endedAt (overlap)", () => {
    const prev = makeSeg({
      endedAt: new Date("2026-04-27T12:18:00Z"),
    });
    const next = makeSeg({
      segmentIdx: 1,
      startedAt: new Date("2026-04-27T12:00:00Z"),
    });
    expect(computeIdleGapMs(prev, next)).toBeNull();
  });
});

describe("describeBoundaryReason / describeLifecycle", () => {
  it("returns specific copy for known boundary reasons", () => {
    expect(describeBoundaryReason("idle_gap")).toMatch(/12 min/);
    expect(describeBoundaryReason("session_end")).toMatch(/SessionEnd/);
    expect(describeBoundaryReason("manual")).toMatch(/manually/);
  });

  it("falls through with the raw reason for unknown values", () => {
    expect(describeBoundaryReason("future_value")).toMatch(/future_value/);
  });

  it("returns lifecycle copy per state", () => {
    expect(describeLifecycle("live")).toMatch(/last 60/);
    expect(describeLifecycle("idle")).toMatch(/no recent/);
    expect(describeLifecycle("stale-crashed")).toMatch(/quit/);
    expect(describeLifecycle("ended")).toMatch(/closed/);
  });
});
