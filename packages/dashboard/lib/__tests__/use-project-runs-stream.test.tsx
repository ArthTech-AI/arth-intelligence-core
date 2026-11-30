/**
 * useProjectRunsStream — vitest jsdom tests for the Knowledge lens SSE hook.
 *
 * Strategy: synchronous tests only, matching the use-session-stream / use-run-stream
 * pattern. MockEventSource is injected via eventSourceCtor so no real network is
 * needed. onRefresh is injected instead of router.refresh() for the same reason.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useProjectRunsStream, DEBOUNCE_MS } from "../use-project-runs-stream";

// next/navigation requires the Next.js router to be mounted — stub it in jsdom.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/knowledge/proj",
  useSearchParams: () => new URLSearchParams(),
}));

// ─── MockEventSource ─────────────────────────────────────────────────────────

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  readyState = 0;
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  open(): void {
    this.readyState = 1;
    this.listeners.get("open")?.forEach((fn) => fn({}));
  }

  emit(type: string, data: string): void {
    this.listeners.get(type)?.forEach((fn) =>
      fn({ type, data } as MessageEvent),
    );
  }

  error(): void {
    this.listeners.get("error")?.forEach((fn) => fn({}));
  }

  static reset(): void {
    MockEventSource.instances = [];
  }

  static latest(): MockEventSource {
    const inst = MockEventSource.instances[MockEventSource.instances.length - 1];
    if (!inst) throw new Error("No MockEventSource instances created");
    return inst;
  }
}

// ─── Setup ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  MockEventSource.reset();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function summaryPayload(status: string, runId = "run_1", projectId = "proj_1"): string {
  return JSON.stringify({
    projectId,
    runId,
    status,
    updatedAt: new Date().toISOString(),
  });
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("useProjectRunsStream", () => {
  it("creates an EventSource with the correct URL", () => {
    renderHook(() =>
      useProjectRunsStream({
        projectId: "my-project",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.latest().url).toContain("/api/stream/projects/my-project/runs/stream");
  });

  it("starts with isConnected=false", () => {
    const { result } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    expect(result.current.isConnected).toBe(false);
  });

  it("sets isConnected=true after open event", () => {
    const { result } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    act(() => MockEventSource.latest().open());
    expect(result.current.isConnected).toBe(true);
  });

  it("calls onRefresh after debounce when run.summary.updated fires", () => {
    const onRefresh = vi.fn();
    renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh,
      }),
    );
    act(() => MockEventSource.latest().open());
    act(() => {
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("running"));
    });
    // Not called yet — within debounce window
    expect(onRefresh).toHaveBeenCalledTimes(0);

    // Advance past debounce
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS + 50));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("debounces: multiple rapid events produce only ONE refresh call", () => {
    const onRefresh = vi.fn();
    renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh,
      }),
    );
    act(() => MockEventSource.latest().open());
    act(() => {
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("running"));
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("running"));
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("running"));
    });
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS + 50));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("sets hasActiveRun=true when status is 'running'", () => {
    const { result } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    act(() => MockEventSource.latest().open());
    act(() => {
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("running"));
    });
    expect(result.current.hasActiveRun).toBe(true);
  });

  it("sets hasActiveRun=true when status is 'queued'", () => {
    const { result } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    act(() => MockEventSource.latest().open());
    act(() => {
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("queued"));
    });
    expect(result.current.hasActiveRun).toBe(true);
  });

  it("sets hasActiveRun=true when status is 'awaiting_user'", () => {
    const { result } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    act(() => MockEventSource.latest().open());
    act(() => {
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("awaiting_user"));
    });
    expect(result.current.hasActiveRun).toBe(true);
  });

  it("does NOT set hasActiveRun=true for terminal status 'completed'", () => {
    const { result } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    act(() => MockEventSource.latest().open());
    act(() => {
      MockEventSource.latest().emit("run.summary.updated", summaryPayload("completed"));
    });
    expect(result.current.hasActiveRun).toBe(false);
  });

  it("reconnects with backoff after error", () => {
    const onRefresh = vi.fn();
    const { result } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh,
      }),
    );
    act(() => MockEventSource.latest().open());
    expect(result.current.isConnected).toBe(true);

    const countBefore = MockEventSource.instances.length;
    act(() => MockEventSource.latest().error());
    expect(result.current.isConnected).toBe(false);

    // Advance past 1s backoff
    act(() => vi.advanceTimersByTime(1100));
    expect(MockEventSource.instances.length).toBeGreaterThan(countBefore);
  });

  it("closes EventSource and clears timers on unmount", () => {
    const { unmount } = renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    const es = MockEventSource.latest();
    unmount();
    expect(es.closed).toBe(true);
  });

  it("URL-encodes the projectId in the SSE endpoint", () => {
    renderHook(() =>
      useProjectRunsStream({
        projectId: "my project/with spaces",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh: vi.fn(),
      }),
    );
    expect(MockEventSource.latest().url).toContain(encodeURIComponent("my project/with spaces"));
  });

  it("ignores malformed SSE data without throwing", () => {
    const onRefresh = vi.fn();
    renderHook(() =>
      useProjectRunsStream({
        projectId: "proj",
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onRefresh,
      }),
    );
    act(() => MockEventSource.latest().open());
    expect(() =>
      act(() => {
        MockEventSource.latest().emit("run.summary.updated", "{ not valid json }");
      }),
    ).not.toThrow();
  });
});
