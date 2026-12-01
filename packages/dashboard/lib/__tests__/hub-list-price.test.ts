/**
 * #296 — the Hub cost column showed the legacy figure ($2.53 for the e2e
 * /calibrate session: one span cost per transcript LINE, several lines per
 * message, priced at retired tiers) while the session headline showed the
 * rate-card total ($1.26). The Hub now shows the headline's number: the same
 * per-turn pricing (priceExtractedTurn / listPriceUsd from @arth/engine) over
 * the session's turn_facts. Fixture: the real per-turn usage of that session.
 */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { listPriceUsd, priceExtractedTurn } from "@arth/engine";
import type { SessionWithSegmentsAndTraces, SegmentWithTraces } from "../traces-schema";

vi.mock("../db", () => ({ getDb: () => ({}) }));
vi.mock("../engine-auth", () => ({ engineAuthHeaders: () => ({}) }));
vi.mock("../orchestrate-flag", () => ({ orchestrateUiEnabled: () => false }));

const { applyListPrice } = await import("../queries-traces");

const fx = JSON.parse(readFileSync(resolve(__dirname, "fixtures/watcher-296/calibrate-turns.json"), "utf8")) as {
  usd: number;
  turns: Array<{ model: string; input: number; output: number; cacheRead: number; cacheCreation: number; cw5: number; cw1: number }>;
};

// Turns one second apart from 18:10:46Z (the session's first turn).
const T0 = Date.parse("2026-12-01T18:10:46.068Z");
const turns = fx.turns.map((t, i) => ({
  messageId: `m${i}`, requestId: null, tsFirst: new Date(T0 + i * 1000).toISOString(), tsLast: new Date(T0 + i * 1000).toISOString(),
  model: t.model, isSidechain: false, input: t.input, cacheRead: t.cacheRead, cacheCreation: t.cacheCreation,
  cacheWrite5m: t.cw5, cacheWrite1h: t.cw1, output: t.output, cacheCreationMissing: false, cacheReadMissing: false,
  speed: null, routingLine: null, usageDisagree: false,
}));

function seg(idx: number, startedAt: string, costUsd: number): SegmentWithTraces {
  return {
    segmentIdx: idx, startedAt, endedAt: null, boundaryReason: "session_start", spanCount: 1, durationMs: 0,
    costUsd, dominantSkill: null, segmentationSource: "live", manualOverride: false, traceIds: [], traces: [],
  };
}

function session(segments: SegmentWithTraces[]): SessionWithSegmentsAndTraces {
  return {
    sessionId: "f572e768", projectId: "app", projectName: null, startedAt: segments[0]!.startedAt, endedAt: null,
    maxLastSpanAt: null, totalSegments: segments.length, totalTraces: 1, totalSpans: 1,
    totalCostUsd: segments.reduce((s, x) => s + (x.costUsd ?? 0), 0), totalDurationMs: 0, segments,
    isOrchestrate: false, runId: null,
  } as SessionWithSegmentsAndTraces;
}

const usdOf = (t: (typeof turns)[number]) => {
  const c = priceExtractedTurn(t).cost;
  return c.kind === "usd" ? c.usd : null;
};

describe("Hub list price (#296)", () => {
  it("the shared pricing reproduces the session's rate-card total", () => {
    expect(listPriceUsd(turns)).toBeCloseTo(fx.usd, 4); // $1.2553
  });

  it("replaces the legacy segment cost with the headline number", () => {
    // The stored segment cost was the legacy $2.53, and the segment started late
    // (18:17:34, the first file the watcher happened to read).
    const s = session([seg(0, "2026-12-01T18:17:34.967Z", 2.53)]);
    applyListPrice(s, turns.map((t) => ({ tsFirst: t.tsFirst, usd: usdOf(t) })), listPriceUsd(turns));
    expect(s.totalCostUsd).toBeCloseTo(1.2553, 4);
    expect(s.segments[0]!.costUsd).toBeCloseTo(1.2553, 4);
  });

  it("splits by segment start and still sums to the session total", () => {
    const s = session([seg(0, "2026-12-01T18:10:00.000Z", 9), seg(1, new Date(T0 + 40_000).toISOString(), 9)]);
    const priced = turns.map((t) => ({ tsFirst: t.tsFirst, usd: usdOf(t) }));
    applyListPrice(s, priced, listPriceUsd(turns));
    const first = priced.slice(0, 40).reduce((a, t) => a + (t.usd ?? 0), 0);
    expect(s.segments[0]!.costUsd).toBeCloseTo(first, 8);
    expect((s.segments[0]!.costUsd ?? 0) + (s.segments[1]!.costUsd ?? 0)).toBeCloseTo(s.totalCostUsd ?? -1, 8);
  });

  it("an all-unpriced segment is null (never a guessed 0)", () => {
    const s = session([seg(0, "2026-12-01T18:10:00.000Z", 1)]);
    applyListPrice(s, [{ tsFirst: "2026-12-01T18:10:01.000Z", usd: null }], null);
    expect(s.segments[0]!.costUsd).toBeNull();
    expect(s.totalCostUsd).toBeNull();
  });
});
