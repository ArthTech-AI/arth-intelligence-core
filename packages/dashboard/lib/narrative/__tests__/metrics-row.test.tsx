/**
 * MetricsRow — 6th cost cell tests + PR #46 regression guard.
 *
 * Verifies:
 *  1. Renders 6 cells when costUsd is a number
 *  2. Renders "—" in the 6th cell when costUsd is null
 *  3. Renders "—" in the 6th cell when costUsd is undefined (default)
 *  4. PR #46 regression: the 5 existing cells are byte-identical when
 *     costUsd is undefined vs when it was not passed (backwards compat)
 *  5. Renders "$0.00" (not "—") when costUsd === 0 (EC-10: $0 vs null)
 */

import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MetricsRow } from "@/components/waterfall/narrative/metrics-row";
import type { SessionMetrics } from "@/lib/narrative/compute-metrics";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const baseMetrics: SessionMetrics = {
  duration: "1m 30s",
  agentCount: 2,
  toolCallCount: 5,
  failureCount: 1,
  costTier: "medium",
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Get all MetricsCell value spans (the text-sm ones, not the label spans). */
function getCellValues() {
  const row = screen.getByTestId("metrics-row");
  // Each cell has data-testid="metrics-cell-<label>".  Grab all of them.
  const cells = row.querySelectorAll("[data-testid^='metrics-cell-']");
  return Array.from(cells).map((cell) => {
    // The value span is the second child (first = label, second = value).
    const spans = cell.querySelectorAll("span");
    return spans[1]?.textContent ?? "";
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("MetricsRow — 6th cell (Cost)", () => {
  it("renders 6 cells when costUsd is a positive number", () => {
    render(<MetricsRow metrics={baseMetrics} costUsd={0.42} />);
    const values = getCellValues();
    expect(values).toHaveLength(6);
    // F4: legacy $ figures carry the "legacy tier rate" label.
    expect(values[5]).toBe("$0.42 (legacy tier rate)†");
  });

  it("renders cost as formatted dollar string", () => {
    render(<MetricsRow metrics={baseMetrics} costUsd={1.5} />);
    expect(screen.getByTestId("metrics-cell-cost")).toHaveTextContent("$1.50");
  });

  it("renders — in the 6th cell when costUsd is null", () => {
    render(<MetricsRow metrics={baseMetrics} costUsd={null} />);
    const values = getCellValues();
    expect(values).toHaveLength(6);
    expect(values[5]).toBe("— (legacy tier rate)†");
  });

  it("renders — in the 6th cell when costUsd is undefined (prop omitted)", () => {
    render(<MetricsRow metrics={baseMetrics} />);
    const values = getCellValues();
    expect(values).toHaveLength(6);
    expect(values[5]).toBe("— (legacy tier rate)†");
  });

  // EC-10: $0 vs null distinction — zero cost (all cache hits) must NOT show "—"
  it("renders $0.00 (not —) when costUsd === 0 (EC-10: zero cost vs no data)", () => {
    render(<MetricsRow metrics={baseMetrics} costUsd={0} />);
    expect(screen.getByTestId("metrics-cell-cost")).toHaveTextContent("$0.00");
  });

  it("renders <$0.01 for sub-cent costs", () => {
    render(<MetricsRow metrics={baseMetrics} costUsd={0.005} />);
    expect(screen.getByTestId("metrics-cell-cost")).toHaveTextContent("<$0.01");
  });
});

describe("MetricsRow — PR #46 regression: 5 existing cells unchanged", () => {
  // When costUsd is undefined (not passed), the 5 PR #46 cells must be
  // byte-identical to their pre-this-feature values.

  it("cell 1 (Duration) is unchanged", () => {
    render(<MetricsRow metrics={baseMetrics} />);
    expect(screen.getByTestId("metrics-cell-duration")).toHaveTextContent("1m 30s");
  });

  it("cell 2 (Agents) is unchanged", () => {
    render(<MetricsRow metrics={baseMetrics} />);
    expect(screen.getByTestId("metrics-cell-agents")).toHaveTextContent("2");
  });

  it("cell 3 (Tool calls) is unchanged", () => {
    render(<MetricsRow metrics={baseMetrics} />);
    expect(screen.getByTestId("metrics-cell-tool-calls")).toHaveTextContent("5");
  });

  it("cell 4 (Failures) is unchanged", () => {
    render(<MetricsRow metrics={baseMetrics} />);
    expect(screen.getByTestId("metrics-cell-failures")).toHaveTextContent("1");
  });

  it("cell 5 (Cost tier) renders the tier label unchanged", () => {
    render(<MetricsRow metrics={baseMetrics} />);
    expect(screen.getByTestId("metrics-cell-cost-tier")).toHaveTextContent("medium");
  });

  it("Cost tier accent is amber for high — unchanged from PR #46", () => {
    render(<MetricsRow metrics={{ ...baseMetrics, costTier: "high" }} />);
    const tierCell = screen.getByTestId("metrics-cell-cost-tier");
    // The value span (second child) should have the amber accent class
    const valueSpan = tierCell.querySelectorAll("span")[1];
    expect(valueSpan?.className).toContain("text-amber-400");
  });

  it("Cost tier accent is yellow for medium — unchanged from PR #46", () => {
    render(<MetricsRow metrics={{ ...baseMetrics, costTier: "medium" }} />);
    const tierCell = screen.getByTestId("metrics-cell-cost-tier");
    const valueSpan = tierCell.querySelectorAll("span")[1];
    expect(valueSpan?.className).toContain("text-yellow-400");
  });

  it("Cost tier accent is emerald for low — unchanged from PR #46", () => {
    render(<MetricsRow metrics={{ ...baseMetrics, costTier: "low" }} />);
    const tierCell = screen.getByTestId("metrics-cell-cost-tier");
    const valueSpan = tierCell.querySelectorAll("span")[1];
    expect(valueSpan?.className).toContain("text-emerald-400");
  });

  it("Cost tier accent is zinc-500 for — — unchanged from PR #46", () => {
    render(<MetricsRow metrics={{ ...baseMetrics, costTier: "—" }} />);
    const tierCell = screen.getByTestId("metrics-cell-cost-tier");
    const valueSpan = tierCell.querySelectorAll("span")[1];
    expect(valueSpan?.className).toContain("text-zinc-500");
  });
});
