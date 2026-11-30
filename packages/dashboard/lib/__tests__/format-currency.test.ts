import { describe, it, expect } from "vitest";
import { formatCost } from "../format-currency";

describe("formatCost", () => {
  it("returns $0.00 for zero", () => {
    expect(formatCost(0)).toBe("$0.00");
  });

  it("returns $0.00 for null", () => {
    expect(formatCost(null)).toBe("$0.00");
  });

  it("returns $0.00 for undefined", () => {
    expect(formatCost(undefined)).toBe("$0.00");
  });

  it("returns <$0.01 for 0.001 (sub-cent)", () => {
    expect(formatCost(0.001)).toBe("<$0.01");
  });

  it("returns <$0.01 for 0.005 (sub-cent)", () => {
    expect(formatCost(0.005)).toBe("<$0.01");
  });

  it("returns 3dp for 0.01 (in [0.01, 0.10) range)", () => {
    expect(formatCost(0.01)).toBe("$0.010");
  });

  it("returns 2dp for 0.15", () => {
    expect(formatCost(0.15)).toBe("$0.15");
  });

  it("returns 2dp for 0.999", () => {
    expect(formatCost(0.999)).toBe("$1.00");
  });

  it("returns 2dp with thousands separator for 1.0", () => {
    expect(formatCost(1.0)).toBe("$1.00");
  });

  it("returns 2dp with thousands separator for 4477.72", () => {
    expect(formatCost(4477.72)).toBe("$4,477.72");
  });
});

// ─── Panel formatter sweep ────────────────────────────────────────────────────
// Verifies that values previously rendered as raw toFixed(4) by the cost panels
// (COST BY MODEL / COST BY SKILL / COST BY SOURCE) now format via the canonical
// 2dp / 3dp / <$0.01 / thousands rules after the C4-residue fix.

describe("formatCost — panel sweep (C4 residue fix)", () => {
  it("$84.8635 → $84.86 (2dp, not 4dp)", () => {
    expect(formatCost(84.8635)).toBe("$84.86");
  });

  it("$124.7081 → $124.71 (2dp, not 4dp)", () => {
    expect(formatCost(124.7081)).toBe("$124.71");
  });

  it("$0.0123 → $0.012 (3dp in [$0.01,$0.10) range)", () => {
    expect(formatCost(0.0123)).toBe("$0.012");
  });

  it("$0.0050 → <$0.01 (sub-cent)", () => {
    expect(formatCost(0.005)).toBe("<$0.01");
  });

  it("$1234.5678 → $1,234.57 (thousands separator + 2dp)", () => {
    expect(formatCost(1234.5678)).toBe("$1,234.57");
  });
});
