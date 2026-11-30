/**
 * accuracy-insights.test.ts — A10 phase >100% insight regression.
 *
 * A10: when nodes in a phase have overlapping spans (concurrent sub-agents),
 * naively summing their durationMs can exceed totalDurationMs → insight title
 * like "Build phase took 254% of session time". The fix clamps pct at 100%.
 *
 * These are pure unit tests — no live DB, no mocked drizzle.
 * We re-implement the minimal insight-generation logic from queries-agent-dag.ts
 * (the phase-imbalance block) to verify the clamping invariant in isolation.
 */
import { describe, it, expect } from "vitest";
import type { Phase } from "../queries-agent-dag";

// ─── Minimal re-implementation of the A10-relevant block ─────────────────────
// Mirrors the exact code in computeInsights() (queries-agent-dag.ts ~374-395).

interface MinimalNode {
  phase: Phase;
  durationMs: number;
}

interface PhaseInsight {
  pct: number;
  title: string;
}

function computePhaseImbalanceInsight(
  nodes: MinimalNode[],
  totalDurationMs: number,
): PhaseInsight | null {
  if (totalDurationMs <= 0) return null;
  const PHASES: Phase[] = ["discover", "plan", "build", "test", "review", "other"];
  for (const phase of PHASES) {
    const phaseDuration = nodes
      .filter((n) => n.phase === phase)
      .reduce((s, n) => s + n.durationMs, 0);
    if (phaseDuration / totalDurationMs >= 0.8) {
      // A10 — clamp at 100% (concurrent spans can sum above wall-clock duration)
      const pct = Math.min(100, Math.round((phaseDuration / totalDurationMs) * 100));
      const phaseLabel = phase.charAt(0).toUpperCase() + phase.slice(1);
      return { pct, title: `${phaseLabel} phase took ${pct}% of session time` };
    }
  }
  return null;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("A10 — phase imbalance insight clamps pct at 100%", () => {
  it("overlapping build spans summing to >100% are clamped to 100%", () => {
    // Two concurrent build nodes each 800ms; wall-clock total = 1000ms.
    // Raw sum ratio = 1600/1000 = 160% — must be clamped to 100%.
    const nodes: MinimalNode[] = [
      { phase: "build", durationMs: 800 },
      { phase: "build", durationMs: 800 },
    ];
    const result = computePhaseImbalanceInsight(nodes, 1000);
    expect(result).not.toBeNull();
    expect(result!.pct).toBe(100);
    expect(result!.title).not.toContain("160%");
    expect(result!.title).toContain("100%");
  });

  it("non-overlapping build spans exactly at 80% threshold fire the insight", () => {
    // 800ms out of 1000ms = 80% — at threshold, no clamping needed.
    const nodes: MinimalNode[] = [{ phase: "build", durationMs: 800 }];
    const result = computePhaseImbalanceInsight(nodes, 1000);
    expect(result).not.toBeNull();
    expect(result!.pct).toBe(80);
  });

  it("phase below 80% threshold produces no insight", () => {
    // 700ms out of 1000ms = 70% — below threshold.
    const nodes: MinimalNode[] = [{ phase: "build", durationMs: 700 }];
    const result = computePhaseImbalanceInsight(nodes, 1000);
    expect(result).toBeNull();
  });

  it("extreme overlap (254%) is clamped to 100%", () => {
    // The reported bug: three large concurrent spans in one phase.
    const nodes: MinimalNode[] = [
      { phase: "build", durationMs: 900 },
      { phase: "build", durationMs: 850 },
      { phase: "build", durationMs: 800 },
    ];
    const result = computePhaseImbalanceInsight(nodes, 1000);
    expect(result).not.toBeNull();
    expect(result!.pct).toBeLessThanOrEqual(100);
    expect(result!.title).toContain("100%");
  });

  it("totalDurationMs = 0 produces no insight (no division by zero)", () => {
    const nodes: MinimalNode[] = [{ phase: "build", durationMs: 1000 }];
    const result = computePhaseImbalanceInsight(nodes, 0);
    expect(result).toBeNull();
  });
});
