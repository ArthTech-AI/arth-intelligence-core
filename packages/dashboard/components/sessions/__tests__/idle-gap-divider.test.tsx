/**
 * IdleGapDivider — vitest jsdom tests (M3.1 / #53).
 */

import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { IdleGapDivider } from "../idle-gap-divider";

afterEach(cleanup);

describe("IdleGapDivider", () => {
  it("renders seconds when gap < 1 minute", () => {
    const { container } = render(<IdleGapDivider gapMs={45_000} />);
    expect(container.textContent).toMatch(/idle 45s/);
  });

  it("renders minutes when 1 min ≤ gap < 1 hour", () => {
    const { container } = render(<IdleGapDivider gapMs={18 * 60 * 1000} />);
    expect(container.textContent).toMatch(/idle 18m/);
  });

  it("renders hours and remaining minutes when gap ≥ 1 hour", () => {
    const { container } = render(
      <IdleGapDivider gapMs={(2 * 60 + 15) * 60 * 1000} />,
    );
    expect(container.textContent).toMatch(/idle 2h 15m/);
  });

  it("omits remaining minutes when whole-hour", () => {
    const { container } = render(<IdleGapDivider gapMs={3 * 60 * 60 * 1000} />);
    expect(container.textContent).toMatch(/idle 3h/);
    expect(container.textContent).not.toMatch(/0m/);
  });

  it("exposes the exact duration via the title attribute", () => {
    const { container } = render(<IdleGapDivider gapMs={18 * 60 * 1000} />);
    const div = container.querySelector("[role='separator']")!;
    expect(div.getAttribute("title")).toMatch(/Idle gap:/);
  });

  it("has a separator role with descriptive aria-label", () => {
    const { container } = render(<IdleGapDivider gapMs={18 * 60 * 1000} />);
    const div = container.querySelector("[role='separator']")!;
    expect(div.getAttribute("aria-label")).toMatch(/idle gap of 18m/i);
  });
});
