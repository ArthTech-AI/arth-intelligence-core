/**
 * insights-dedup.test.ts — dedup-by-id invariant for computeInsights.
 *
 * When the same insight id fires more than once (e.g. a retry-loop insight
 * produced at two different span counts during incremental SSE updates), the
 * dedup pass must retain only one row — the last/highest count.
 *
 * These are pure unit tests; they re-implement the minimal dedup logic from
 * computeInsights() in queries-agent-dag.ts to verify the invariant in
 * isolation without a live DB.
 */
import { describe, it, expect } from "vitest";
import type { SessionInsight } from "../queries-agent-dag";

// ─── Minimal re-implementation of the dedup block ────────────────────────────
// Mirrors the exact logic added in computeInsights() after the raw.push() loop.

const SEVERITY_ORDER: Record<SessionInsight["severity"], number> = {
  concern: 0,
  watch: 1,
  good: 2,
};

const INSIGHT_CAP = 10;

function applyDedup(raw: SessionInsight[]): SessionInsight[] {
  const deduped = new Map<string, SessionInsight>();
  for (const ins of raw) deduped.set(ins.id, ins);
  const unique = [...deduped.values()];
  unique.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return unique.slice(0, INSIGHT_CAP);
}

// ─── Test helpers ─────────────────────────────────────────────────────────────

function makeInsight(
  id: string,
  title: string,
  severity: SessionInsight["severity"] = "watch",
): SessionInsight {
  return { id, severity, title, description: "", suggestion: null };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("computeInsights dedup-by-id", () => {
  it("two same-key retry-loop insights → only one survives (the last / highest count)", () => {
    const raw: SessionInsight[] = [
      makeInsight("retry-conv", "Conversation called Bash 186× — possible retry loop"),
      makeInsight("retry-conv", "Conversation called Bash 555× — possible retry loop"),
    ];
    const result = applyDedup(raw);
    expect(result).toHaveLength(1);
    expect(result[0].title).toContain("555×");
  });

  it("distinct ids are preserved", () => {
    const raw: SessionInsight[] = [
      makeInsight("retry-conv", "Conversation called Bash 555×"),
      makeInsight("retry-agent", "Agent called Read 45×"),
    ];
    const result = applyDedup(raw);
    expect(result).toHaveLength(2);
  });

  it("no duplicates → original order preserved (within severity)", () => {
    const raw: SessionInsight[] = [
      makeInsight("tool-error-rate", "High tool failure rate", "concern"),
      makeInsight("retry-conv", "Conversation retry loop", "watch"),
    ];
    const result = applyDedup(raw);
    expect(result).toHaveLength(2);
    // concern before watch
    expect(result[0].id).toBe("tool-error-rate");
    expect(result[1].id).toBe("retry-conv");
  });

  it("three occurrences of same id → only last survives", () => {
    const raw: SessionInsight[] = [
      makeInsight("retry-conv", "Bash 100×"),
      makeInsight("retry-conv", "Bash 300×"),
      makeInsight("retry-conv", "Bash 555×"),
    ];
    const result = applyDedup(raw);
    expect(result).toHaveLength(1);
    expect(result[0].title).toContain("555×");
  });

  it("empty input → empty output", () => {
    expect(applyDedup([])).toHaveLength(0);
  });
});
