/**
 * cost-value.test.tsx — CostValue renderer covers every kind (SC-21).
 * Missing data is never rendered as $0; only local0 may show "$0".
 */

import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { CostValue } from "@arth/engine";
import { CostValueText, describeCost, formatUsd } from "../cost-value";

afterEach(cleanup);

function text(cost: CostValue): string {
  render(<CostValueText cost={cost} testId="c" />);
  return screen.getByTestId("c").textContent ?? "";
}

describe("CostValueText", () => {
  it("usd list-price estimate: figure with the estimate glyph", () => {
    const out = text({ kind: "usd", usd: 1.5, label: "list_price_estimate_not_billed" });
    expect(out).toContain("$1.50");
    expect(out).toContain("≈");
    expect(out.toLowerCase()).toContain("not billed");
  });

  it("usd estimate label uses a different glyph", () => {
    expect(describeCost({ kind: "usd", usd: 2, label: "estimate" }).glyph).toBe("~");
  });

  it("local0 renders a labelled zero", () => {
    expect(text({ kind: "local0" })).toBe("$0.00 (local)");
  });

  it("unknown renders 'price unknown', never $0", () => {
    const out = text({ kind: "unknown", reason: "unregistered_model" });
    expect(out).toBe("price unknown");
    expect(out).not.toContain("$");
  });

  it("na renders 'n/a: <reason>', never $0", () => {
    const out = text({ kind: "na", reason: "fast_rate_unpublished" });
    expect(out).toBe("n/a: fast rate unpublished");
    expect(out).not.toContain("$");
  });

  it("zero rules: usd exactly 0 is $0.00; only (0, 0.0001) is <$0.0001", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.00003)).toBe("<$0.0001");
    expect(formatUsd(0.0000001)).toBe("<$0.0001");
    expect(formatUsd(0.0001)).toBe("$0.0001");
    expect(formatUsd(Number.NaN)).toBe("n/a: invalid value");
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("n/a: invalid value");
    expect(text({ kind: "usd", usd: 0, label: "list_price_estimate_not_billed" })).toContain("$0.00");
    cleanup();
    expect(text({ kind: "usd", usd: 0.00002, label: "list_price_estimate_not_billed" })).toContain("<$0.0001");
  });

  it("keeps sub-cent precision and delegates >= $0.01 to the canonical formatter", () => {
    expect(formatUsd(0.0005)).toBe("$0.0005");
    expect(formatUsd(0.0099)).toBe("$0.0099");
    expect(formatUsd(0.15)).toBe("$0.15");
    expect(formatUsd(4477.723)).toBe("$4,477.72");
  });

  it("renders every na reason as readable text", () => {
    for (const [reason, readable] of [
      ["inconsistent_cache_split", "inconsistent cache split"],
      ["cache_creation_missing", "cache creation missing"],
      ["cache_read_missing", "cache read missing"],
      ["fast_rate_unpublished", "fast rate unpublished"],
    ]) {
      expect(text({ kind: "na", reason })).toBe(`n/a: ${readable}`);
      cleanup();
    }
  });

  it("exposes the kind for assertions and mutes unpriced values", () => {
    render(<CostValueText cost={{ kind: "unknown", reason: "unregistered_model" }} testId="c" />);
    expect(screen.getByTestId("c")).toHaveAttribute("data-cost-kind", "unknown");
    expect(screen.getByTestId("c").className).toContain("text-zinc-400");
  });
});
