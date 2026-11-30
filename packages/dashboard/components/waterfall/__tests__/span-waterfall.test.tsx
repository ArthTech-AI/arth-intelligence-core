/**
 * span-waterfall.test.tsx — windowed rendering regression test (#253).
 *
 * A 1,900+ span live session used to mount every row unconditionally. This
 * verifies the @tanstack/react-virtual windowing actually bounds the number
 * of mounted rows regardless of how many spans are passed in.
 *
 * jsdom has no real layout engine, so we stub `offsetHeight` on the scroll
 * viewport to give the virtualizer a non-zero container to measure against
 * (@tanstack/virtual-core reads element.offsetWidth/offsetHeight directly —
 * see getRect() in virtual-core/dist/esm/index.js).
 */

import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { SpanWaterfall } from "../span-waterfall";
import type { SpanRow } from "@/lib/traces-schema";

afterEach(() => {
  cleanup();
});

// Give every scroll-container element a fixed 560px offsetHeight so the
// virtualizer computes a bounded visible window instead of collapsing to 0.
let offsetHeightSpy: ReturnType<typeof Object.getOwnPropertyDescriptor>;

beforeAll(() => {
  offsetHeightSpy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => 560,
  });
});

afterAll(() => {
  if (offsetHeightSpy) {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeightSpy);
  }
});

function makeSpans(count: number): SpanRow[] {
  const spans: Partial<SpanRow>[] = [];
  for (let i = 0; i < count; i++) {
    spans.push({
      spanId: `span-${i}`,
      traceId: "trace-1",
      seq: i,
      name: `tool.call.${i}`,
      skillName: null,
      agentName: null,
      taskSubject: null,
      agentCostTier: null,
      durationMs: 10,
      startNs: BigInt(i * 1_000_000),
      endNs: BigInt(i * 1_000_000 + 10_000_000),
      attributes: {},
      parentSpanId: null,
    });
  }
  return spans as SpanRow[];
}

describe("SpanWaterfall — windowed rendering", () => {
  it("mounts far fewer rows than the total span count for a large trace", () => {
    const spans = makeSpans(500);
    render(
      <SpanWaterfall spans={spans} traceDurationMs={5000} traceStartNs={BigInt(0)} />,
    );

    const rendered = screen.getAllByTestId("waterfall-row");
    expect(rendered.length).toBeGreaterThan(0);
    // Windowing must bound the mounted count well below the full 500 spans —
    // with a 560px viewport and ~29px row estimate, this is on the order of
    // a few dozen rows (visible + overscan), never anywhere near 500.
    expect(rendered.length).toBeLessThan(100);
  });

  it("renders every row when the span count is small (no windowing needed)", () => {
    const spans = makeSpans(5);
    render(
      <SpanWaterfall spans={spans} traceDurationMs={5000} traceStartNs={BigInt(0)} />,
    );

    const rendered = screen.getAllByTestId("waterfall-row");
    expect(rendered.length).toBe(5);
  });

  it("shows the empty state when there are no spans", () => {
    render(<SpanWaterfall spans={[]} traceDurationMs={0} traceStartNs={BigInt(0)} />);
    expect(screen.getByText(/No spans recorded yet/i)).toBeInTheDocument();
  });
});
