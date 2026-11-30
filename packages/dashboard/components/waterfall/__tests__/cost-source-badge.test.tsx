/**
 * Tests for CostSourceBadge — proves the right label + accessibility attrs
 * are rendered for each cost_source value, and that null/empty sources
 * render nothing (no claim of accuracy when there's no data).
 */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { CostSourceBadge } from "../cost-source-badge";

describe("CostSourceBadge", () => {
  it("renders 'Reported by Claude Code' for native_exact", () => {
    const { container } = render(<CostSourceBadge costSource="native_exact" />);
    expect(container.textContent).toMatch(/Reported by Claude Code/i);
    expect(container.querySelector("[data-cost-source='native_exact']")).toBeDefined();
  });

  it("renders 'Estimated' for hook_inferred", () => {
    const { container } = render(<CostSourceBadge costSource="hook_inferred" />);
    expect(container.textContent).toMatch(/Estimated/i);
    expect(container.querySelector("[data-cost-source='hook_inferred']")).toBeDefined();
  });

  it("renders 'Native OTEL off' for expected_but_missing", () => {
    render(<CostSourceBadge costSource="expected_but_missing" />);
    expect(screen.getByText(/Native OTEL off/i)).toBeDefined();
  });

  it("renders nothing for null", () => {
    const { container } = render(<CostSourceBadge costSource={null} />);
    expect(container.textContent).toBe("");
  });

  it("renders nothing for undefined", () => {
    const { container } = render(<CostSourceBadge costSource={undefined} />);
    expect(container.textContent).toBe("");
  });

  it("renders nothing for empty string", () => {
    const { container } = render(<CostSourceBadge costSource="" />);
    expect(container.textContent).toBe("");
  });

  it("falls back to raw value for unknown source (forward-compat)", () => {
    render(<CostSourceBadge costSource="future_source_v3" />);
    expect(screen.getByText(/future_source_v3/i)).toBeDefined();
  });

  it("includes a title attr explaining accuracy for native_exact", () => {
    const { container } = render(<CostSourceBadge costSource="native_exact" />);
    const badge = container.querySelector("[data-cost-source='native_exact']");
    const title = badge?.getAttribute("title") ?? "";
    expect(title).toMatch(/Anthropic-authoritative|native OTEL/i);
  });

  it("includes a title attr warning about drift for hook_inferred", () => {
    const { container } = render(<CostSourceBadge costSource="hook_inferred" />);
    const badge = container.querySelector("[data-cost-source='hook_inferred']");
    const title = badge?.getAttribute("title") ?? "";
    expect(title).toMatch(/may drift|pricing|token counts/i);
  });
});
