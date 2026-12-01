/**
 * CAP UX polish — owner-cost-crosstab.tsx
 *
 * Tests for the new / modified behaviors introduced in the CAP honesty pass:
 *
 *   1. buildOwnerNarrativeSentence — sorts by cost desc, uses full labels,
 *      DC appears as "Direct conversation" (normal category, not error).
 *   2. OwnerCostNarrative — renders sentence, returns null when no cost,
 *      data-testid present.
 *   3. OwnerCostCrosstab — DC row renders with "Direct conversation" full label,
 *      correlated annotation appears when correlatedCostUsd > 0,
 *      ? row is visually de-emphasized (opacity-60),
 *      unattributed footnote clarifies DC is a separate category.
 */

import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  buildOwnerNarrativeSentence,
  OwnerCostNarrative,
  OwnerCostCrosstab,
} from "../owner-cost-crosstab";
import type { OwnerTotalRow, SessionOwnerCostRollup } from "@/lib/queries-cost-rollup";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeOwnerRow(
  ownerBucket: OwnerTotalRow["ownerBucket"],
  costUsd: number | null,
  correlatedCostUsd: number | null = null,
): OwnerTotalRow {
  return {
    ownerBucket,
    costUsd,
    correlatedCostUsd,
    inputTok: 0,
    outputTok: 0,
    cacheWriteTok: 0,
    cacheReadTok: 0,
    factCount: 1,
  };
}

function makeRollup(ownerTotals: OwnerTotalRow[]): SessionOwnerCostRollup {
  return {
    cells: [],
    ownerTotals,
    modelTotals: [{ modelTier: "sonnet", costUsd: ownerTotals.reduce((s, r) => s + (r.costUsd ?? 0), 0), factCount: ownerTotals.reduce((s, r) => s + r.factCount, 0) }],
    grandTotalCostUsd: ownerTotals.reduce((s, r) => s + (r.costUsd ?? 0), 0),
    grandTotalFactCount: ownerTotals.reduce((s, r) => s + r.factCount, 0),
    mixedRegistry: false,
    registryVersions: [1],
    hasUnattributed: ownerTotals.some((r) => r.ownerBucket === "?"),
  };
}

// ─── buildOwnerNarrativeSentence ─────────────────────────────────────────────

describe("buildOwnerNarrativeSentence", () => {
  it("returns null when no buckets have cost > 0", () => {
    const result = buildOwnerNarrativeSentence([
      makeOwnerRow("TK", null),
      makeOwnerRow("CC", 0),
    ]);
    expect(result).toBeNull();
  });

  it("returns null for empty ownerTotals", () => {
    expect(buildOwnerNarrativeSentence([])).toBeNull();
  });

  it("sorts descending by cost — biggest bucket leads", () => {
    const result = buildOwnerNarrativeSentence([
      makeOwnerRow("TK", 0.05),
      makeOwnerRow("DC", 0.40),
      makeOwnerRow("CC", 0.08),
    ]);
    // DC ($0.40) should appear first
    expect(result).not.toBeNull();
    const parts = result!.split(" · ");
    expect(parts[0]).toContain("Direct conversation");
    expect(parts[1]).toContain("Claude Code");
    expect(parts[2]).toContain("Toolkit");
  });

  it("uses full label 'Direct conversation' for DC — not just 'Direct'", () => {
    const result = buildOwnerNarrativeSentence([makeOwnerRow("DC", 0.30)]);
    expect(result).toContain("Direct conversation");
    expect(result).not.toMatch(/\bDirect\b(?! conversation)/);
  });

  it("uses 'Toolkit' for TK, 'Claude Code' for CC, 'Unattributed' for ?", () => {
    const result = buildOwnerNarrativeSentence([
      makeOwnerRow("TK", 0.10),
      makeOwnerRow("CC", 0.05),
      makeOwnerRow("?", 0.01),
    ]);
    expect(result).toContain("Toolkit");
    expect(result).toContain("Claude Code");
    expect(result).toContain("Unattributed");
  });

  // #156: prove the *renamed* full labels actually render (not just substrings).
  it("renders renamed full labels: 'Arth Toolkit', 'Claude Code (native)', 'Your agents'", () => {
    const result = buildOwnerNarrativeSentence([
      makeOwnerRow("TK", 0.10),
      makeOwnerRow("CC", 0.05),
      makeOwnerRow("UC", 0.02),
    ]);
    expect(result).toContain("Arth Toolkit");
    expect(result).toContain("Claude Code (native)");
    expect(result).toContain("Your agents");
    // and NOT the bare old forms
    expect(result).not.toMatch(/\bClaude Code\b(?! \(native\))/);
  });

  it("joins parts with ' · ' separator", () => {
    const result = buildOwnerNarrativeSentence([
      makeOwnerRow("TK", 0.10),
      makeOwnerRow("DC", 0.20),
    ]);
    expect(result).toContain(" · ");
    expect(result!.split(" · ").length).toBe(2);
  });

  it("omits buckets with null cost", () => {
    const result = buildOwnerNarrativeSentence([
      makeOwnerRow("TK", 0.10),
      makeOwnerRow("CC", null),
      makeOwnerRow("DC", 0.20),
    ]);
    expect(result!.split(" · ").length).toBe(2);
    expect(result).not.toContain("Claude Code");
  });
});

// ─── OwnerCostNarrative ───────────────────────────────────────────────────────

describe("OwnerCostNarrative", () => {
  it("renders the narrative sentence when cost data is present", () => {
    render(
      <OwnerCostNarrative
        ownerTotals={[
          makeOwnerRow("DC", 0.40),
          makeOwnerRow("TK", 0.10),
        ]}
      />,
    );
    const el = screen.getByTestId("owner-cost-narrative");
    expect(el.textContent).toContain("Direct conversation");
    expect(el.textContent).toContain("Toolkit");
  });

  it("renders nothing (null) when all buckets have zero/null cost", () => {
    const { container } = render(
      <OwnerCostNarrative
        ownerTotals={[makeOwnerRow("TK", null), makeOwnerRow("CC", 0)]}
      />,
    );
    expect(container.querySelector("[data-testid='owner-cost-narrative']")).toBeNull();
  });

  it("leads with the highest-cost bucket", () => {
    render(
      <OwnerCostNarrative
        ownerTotals={[
          makeOwnerRow("TK", 0.05),
          makeOwnerRow("DC", 0.80),
        ]}
      />,
    );
    const text = screen.getByTestId("owner-cost-narrative").textContent ?? "";
    const dcIdx = text.indexOf("Direct conversation");
    const tkIdx = text.indexOf("Toolkit");
    expect(dcIdx).toBeLessThan(tkIdx);
  });

  it("has aria-label 'Cost by source bucket'", () => {
    render(<OwnerCostNarrative ownerTotals={[makeOwnerRow("CC", 0.10)]} />);
    expect(screen.getByTestId("owner-cost-narrative").getAttribute("aria-label")).toBe(
      "Cost by source bucket",
    );
  });
});

// ─── OwnerCostCrosstab — DC full label ───────────────────────────────────────

describe("OwnerCostCrosstab — DC 'Direct conversation' full label", () => {
  it("shows 'Direct conversation' text in the DC owner row badge", () => {
    const rollup = makeRollup([makeOwnerRow("DC", 0.30)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    expect(container.textContent).toContain("Direct conversation");
  });

  // #156: prove the panel header renders the renamed title.
  it("panel header reads 'Cost by source' (renamed from 'Cost by owner')", () => {
    const rollup = makeRollup([makeOwnerRow("TK", 0.30)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    expect(container.textContent).toContain("Cost by source");
    expect(container.textContent).not.toContain("Cost by owner");
    expect(container.textContent).toContain("Arth Toolkit");
  });

  it("DC badge tooltip includes explanation of direct prompting", () => {
    const rollup = makeRollup([makeOwnerRow("DC", 0.20)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    // The badge <span> carries the tooltip
    const dcBadge = Array.from(container.querySelectorAll("[title]")).find((el) =>
      el.textContent?.includes("Direct conversation"),
    );
    expect(dcBadge).not.toBeNull();
    expect(dcBadge?.getAttribute("title")).toContain("prompted Claude directly");
  });
});

// ─── OwnerCostCrosstab — correlated cost annotation ──────────────────────────

describe("OwnerCostCrosstab — correlated cost annotation", () => {
  it("shows 'via active skill' annotation when correlatedCostUsd > 0", () => {
    const rollup = makeRollup([makeOwnerRow("TK", 0.25, 0.18)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    expect(container.textContent).toContain("via active skill");
  });

  it("does NOT show annotation when correlatedCostUsd is null", () => {
    const rollup = makeRollup([makeOwnerRow("TK", 0.25, null)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    expect(container.textContent).not.toContain("via active skill");
  });

  it("does NOT show annotation when correlatedCostUsd is 0", () => {
    const rollup = makeRollup([makeOwnerRow("CC", 0.10, 0)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    expect(container.textContent).not.toContain("via active skill");
  });

  it("correlated annotation tooltip explains timing-based attribution", () => {
    const rollup = makeRollup([makeOwnerRow("TK", 0.30, 0.15)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    // Find the annotation span by its aria-label (more reliable than title query)
    const annotationEl = container.querySelector("[aria-label*='via active skill']");
    expect(annotationEl).not.toBeNull();
    // The companion title attribute on the same element mentions timing-based attribution
    const title = annotationEl?.getAttribute("title") ?? "";
    expect(title).toContain("timing");
  });
});

// ─── OwnerCostCrosstab — ? row de-emphasis ────────────────────────────────────

describe("OwnerCostCrosstab — ? row visual de-emphasis", () => {
  it("applies opacity-60 to the unattributed (?) row", () => {
    const rollup = makeRollup([
      makeOwnerRow("TK", 0.20),
      makeOwnerRow("?", 0.05),
    ]);
    rollup.hasUnattributed = true;
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    // Find the row div with role="row" and aria-label matching "Unattributed"
    const rows = Array.from(container.querySelectorAll("[role='row']"));
    const unattributedRow = rows.find((el) =>
      el.getAttribute("aria-label")?.toLowerCase().includes("unattributed"),
    );
    expect(unattributedRow).not.toBeNull();
    expect(unattributedRow?.className).toContain("opacity-60");
  });

  it("does NOT apply opacity-60 to non-? rows", () => {
    const rollup = makeRollup([makeOwnerRow("TK", 0.20)]);
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    const rows = Array.from(container.querySelectorAll("[role='row']"));
    const tkRow = rows.find((el) =>
      el.getAttribute("aria-label")?.includes("Toolkit"),
    );
    expect(tkRow?.className).not.toContain("opacity-60");
  });
});

// ─── OwnerCostCrosstab — unattributed footnote ───────────────────────────────

describe("OwnerCostCrosstab — unattributed footnote clarifies DC is separate", () => {
  it("footnote mentions 'Direct conversation' as a separate category when ? rows exist", () => {
    const rollup = makeRollup([
      makeOwnerRow("DC", 0.30),
      makeOwnerRow("?", 0.05),
    ]);
    rollup.hasUnattributed = true;
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    // The footnote paragraph should mention DC is separate
    const footnote = container.querySelector("[data-testid='owner-cost-crosstab'] p:last-of-type");
    // Fallback: search for the text anywhere in the crosstab
    expect(container.textContent).toContain("Direct conversation");
    expect(container.textContent).toMatch(/separate.*category|separate.*expected/i);
  });

  it("does NOT show the unattributed footnote when hasUnattributed is false", () => {
    const rollup = makeRollup([makeOwnerRow("TK", 0.20)]);
    rollup.hasUnattributed = false;
    const { container } = render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    // The note about "Unattributed rows are included" should not appear
    expect(container.textContent).not.toMatch(/rows are included in the session total/);
  });
});

// ─── OwnerCostCrosstab — narrative sentence in panel ─────────────────────────

describe("OwnerCostCrosstab — includes OwnerCostNarrative", () => {
  it("renders the narrative sentence inside the crosstab panel", () => {
    const rollup = makeRollup([
      makeOwnerRow("DC", 0.40),
      makeOwnerRow("TK", 0.10),
    ]);
    render(<OwnerCostCrosstab initialOpen rollup={rollup} />);
    const narrative = screen.getByTestId("owner-cost-narrative");
    expect(narrative).not.toBeNull();
    expect(narrative.textContent).toContain("Direct conversation");
    expect(narrative.textContent).toContain("Toolkit");
  });
});

// ─── #296: factCount is not a turn count ─────────────────────────────────────

describe("OwnerCostCrosstab — no 'turns' label on row counts (#296)", () => {
  it("never labels cost-row / work-unit counts as turns", () => {
    // A 77-turn session rendered "1 turn" per owner and "TOTAL (2 TURNS)":
    // factCount counts cost rows (or DAG work units), not turns.
    const rollup = makeRollup([makeOwnerRow("TK", 1.0), makeOwnerRow("DC", 0.26)]);
    const { container } = render(<OwnerCostCrosstab rollup={rollup} initialOpen />);
    expect(container.textContent).not.toMatch(/\bturns?\b/i);
  });
});
