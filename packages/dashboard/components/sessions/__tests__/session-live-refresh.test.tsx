/**
 * session-live-refresh.test.tsx — SSE refresh throttling regression test (#253).
 *
 * router.refresh() on the session detail page reruns the full session-agent-DAG
 * scan server-side. Before this fix, every SSE event (rAF-batched, but still up
 * to ~60/sec during a sustained span.added burst) triggered a fresh
 * router.refresh(). This verifies a burst of events collapses to a bounded
 * number of refreshes instead of one per event.
 *
 * useSessionStream is mocked so the test can invoke its onEvent callback
 * directly, synchronously simulating a burst — no real EventSource needed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";

const { capturedOnEvent, mockRefresh } = vi.hoisted(() => ({
  capturedOnEvent: { current: null as (() => void) | null },
  mockRefresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh }),
}));

vi.mock("@/lib/use-session-stream", () => ({
  useSessionStream: (opts: { onEvent: () => void }) => {
    capturedOnEvent.current = opts.onEvent;
    return "open";
  },
}));

const { SessionLiveRefresh } = await import("../session-live-refresh");

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  mockRefresh.mockClear();
  capturedOnEvent.current = null;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SessionLiveRefresh — refresh throttling", () => {
  it("refreshes immediately on the first event (leading edge)", () => {
    render(<SessionLiveRefresh sessionId="sess-1" active={true} />);
    expect(capturedOnEvent.current).not.toBeNull();

    capturedOnEvent.current!();

    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("collapses a burst of events into leading + one trailing refresh, not one per event", () => {
    render(<SessionLiveRefresh sessionId="sess-1" active={true} />);

    // Simulate a burst: 50 span.added events arriving within the same window.
    for (let i = 0; i < 50; i++) {
      capturedOnEvent.current!();
      vi.advanceTimersByTime(10); // 500ms total — well inside the 2s window
    }

    // Leading edge fired once; the rest were coalesced into a pending trailing call.
    expect(mockRefresh).toHaveBeenCalledTimes(1);

    // Advance past the throttle window — the trailing refresh should fire.
    vi.advanceTimersByTime(2_000);
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });

  it("refreshes on every event when events are spaced beyond the throttle window", () => {
    render(<SessionLiveRefresh sessionId="sess-1" active={true} />);

    capturedOnEvent.current!();
    expect(mockRefresh).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_500);
    capturedOnEvent.current!();
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });
});
