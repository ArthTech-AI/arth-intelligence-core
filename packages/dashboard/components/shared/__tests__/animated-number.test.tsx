/**
 * AnimatedNumber — vitest jsdom tests (M2.3 / #56).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import { AnimatedNumber } from "../animated-number";

beforeEach(() => {
  vi.useFakeTimers();
  // Default: no reduced-motion preference.
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("AnimatedNumber", () => {
  it("renders the formatted value", () => {
    const { container } = render(
      <AnimatedNumber value={42} format={(n) => `${n} spans`} />,
    );
    expect(container.textContent).toBe("42 spans");
  });

  it("does not flash on first render (no previous value to compare)", () => {
    const { container } = render(<AnimatedNumber value={10} />);
    const span = container.querySelector("span")!;
    expect(span.dataset.changed).toBeUndefined();
  });

  it("flashes data-changed=true when value changes", () => {
    const { container, rerender } = render(<AnimatedNumber value={10} />);
    rerender(<AnimatedNumber value={11} />);
    const span = container.querySelector("span")!;
    expect(span.dataset.changed).toBe("true");
  });

  it("clears data-changed after the flash duration", () => {
    const { container, rerender } = render(
      <AnimatedNumber value={10} flashMs={400} />,
    );
    rerender(<AnimatedNumber value={11} flashMs={400} />);
    expect(container.querySelector("span")!.dataset.changed).toBe("true");
    act(() => {
      vi.advanceTimersByTime(401);
    });
    expect(container.querySelector("span")!.dataset.changed).toBeUndefined();
  });

  it("does NOT flash when reduced motion is preferred", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }));
    const { container, rerender } = render(<AnimatedNumber value={10} />);
    rerender(<AnimatedNumber value={11} />);
    expect(container.querySelector("span")!.dataset.changed).toBeUndefined();
  });

  it("renders raw number when no format provided", () => {
    const { container } = render(<AnimatedNumber value={7} />);
    expect(container.textContent).toBe("7");
  });
});
