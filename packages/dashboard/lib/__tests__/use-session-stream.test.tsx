/**
 * useSessionStream — vitest jsdom tests for the SSE hook (M2.2 / #56), plus
 * the shared-connection layer added for #252 (Chrome's 6-connections-per-host
 * cap was exhausted by one EventSource per hook instance / per tab).
 *
 * Uses a MockEventSource injected via the eventSourceCtor opt so we don't
 * depend on a live engine. Asserts: connection state transitions, rAF-batched
 * event delivery, fallback after 3 failures, cleanup on unmount, plus the
 * shared-connection guarantees from shared-event-source.ts — one EventSource
 * per URL no matter how many hook instances subscribe, per-session filtering
 * on the shared wildcard stream, fallback status propagating to every
 * subscriber, and leader handoff across simulated tabs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useSessionStream, useAllSessionsStream } from "../use-session-stream";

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

  // Test-only helpers
  open(): void {
    this.readyState = 1;
    this.listeners.get("open")?.forEach((fn) => fn({}));
  }
  emit(type: string, data?: unknown): void {
    this.listeners.get(type)?.forEach((fn) => fn({ type, data }));
  }
  error(): void {
    this.listeners.get("error")?.forEach((fn) => fn({}));
  }

  static reset(): void {
    MockEventSource.instances = [];
  }
  static latest(): MockEventSource {
    return MockEventSource.instances[MockEventSource.instances.length - 1];
  }
}

// ─── Setup ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  MockEventSource.reset();
  vi.useFakeTimers();
  // jsdom rAF -> setTimeout(0)
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    return setTimeout(() => cb(performance.now()), 0) as unknown as number;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("useSessionStream", () => {
  it("returns 'idle' when sessionId is null", () => {
    const onEvent = vi.fn();
    const { result } = renderHook(() =>
      useSessionStream({
        sessionId: null,
        onEvent,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    expect(result.current).toBe("idle");
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it("opens an EventSource and transitions to 'open' on connect", () => {
    const onEvent = vi.fn();
    const { result } = renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    expect(result.current).toBe("connecting");
    expect(MockEventSource.instances).toHaveLength(1);
    // #252: connects to the shared wildcard stream, not a per-session route —
    // filtering by sessionId happens client-side on the shared connection.
    expect(MockEventSource.latest().url).toBe("/api/stream/sessions");

    act(() => MockEventSource.latest().open());
    expect(result.current).toBe("open");
  });

  it("calls onEvent (rAF-batched) when ArthEvent types arrive", () => {
    const onEvent = vi.fn();
    renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    act(() => MockEventSource.latest().open());

    // 5 events in the same tick → coalesced to 1 onEvent call after rAF
    act(() => {
      MockEventSource.latest().emit("span.added");
      MockEventSource.latest().emit("span.added");
      MockEventSource.latest().emit("session.updated");
      MockEventSource.latest().emit("segment.opened");
      MockEventSource.latest().emit("span.added");
    });
    expect(onEvent).toHaveBeenCalledTimes(0); // not flushed yet
    act(() => {
      vi.advanceTimersByTime(1); // flush the rAF (mocked to setTimeout(0))
    });
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("transitions to 'fallback' after 3 consecutive errors", () => {
    const onEvent = vi.fn();
    const { result } = renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );

    // Failure 1
    act(() => MockEventSource.latest().error());
    expect(result.current).toBe("connecting");
    act(() => vi.advanceTimersByTime(1000));
    // Failure 2 (new ES instance after reconnect)
    act(() => MockEventSource.latest().error());
    expect(result.current).toBe("connecting");
    act(() => vi.advanceTimersByTime(2000));
    // Failure 3 → fallback
    act(() => MockEventSource.latest().error());
    expect(result.current).toBe("fallback");
  });

  it("recovers consecutiveFailures count after a successful open", () => {
    const onEvent = vi.fn();
    const { result } = renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    // 2 failures, then open
    act(() => MockEventSource.latest().error());
    act(() => vi.advanceTimersByTime(1000));
    act(() => MockEventSource.latest().error());
    act(() => vi.advanceTimersByTime(2000));
    act(() => MockEventSource.latest().open());
    expect(result.current).toBe("open");
    // Now 3 fresh failures should be needed for fallback (counter reset)
    act(() => MockEventSource.latest().error());
    act(() => vi.advanceTimersByTime(1000));
    act(() => MockEventSource.latest().error());
    act(() => vi.advanceTimersByTime(2000));
    expect(result.current).toBe("connecting");
    act(() => MockEventSource.latest().error());
    expect(result.current).toBe("fallback");
  });

  it("closes the EventSource on unmount", () => {
    const onEvent = vi.fn();
    const { unmount } = renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    const es = MockEventSource.latest();
    expect(es.closed).toBe(false);
    unmount();
    expect(es.closed).toBe(true);
  });

  it("uses custom url builder when provided", () => {
    const onEvent = vi.fn();
    renderHook(() =>
      useSessionStream({
        sessionId: "sess-X",
        onEvent,
        url: (id) => `https://other-host/stream?session=${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    expect(MockEventSource.latest().url).toBe("https://other-host/stream?session=sess-X");
  });
});

// ─── Fakes for cross-tab coordination (#252) ─────────────────────────────────
//
// Real browsers scope both navigator.locks and BroadcastChannel(name) to the
// whole origin, not to a single tab — so to simulate "two tabs" honestly we
// give two independent module instances (via vi.resetModules + dynamic
// import) a *shared* fake LockManager and a *shared* fake BroadcastChannel
// registry, exactly like two real tabs would share the real browser-level
// APIs. jsdom implements neither, which is also why the tests above default
// to "always leader" (see FALLBACK_AFTER_FAILURES et al. — no Locks means no
// cross-tab race, so a single tab's hooks still collapse to one EventSource).

class FakeLockManager {
  private held = new Map<string, boolean>();
  private queue = new Map<string, Array<() => void>>();

  request(
    name: string,
    options: { mode: "exclusive"; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void> {
    return new Promise((resolveOuter) => {
      const attempt = (): void => {
        if (options.signal?.aborted) {
          resolveOuter();
          return;
        }
        if (!this.held.get(name)) {
          this.held.set(name, true);
          callback(null).then(() => {
            this.held.set(name, false);
            resolveOuter();
            const next = this.queue.get(name)?.shift();
            next?.();
          });
        } else {
          if (!this.queue.has(name)) this.queue.set(name, []);
          this.queue.get(name)!.push(attempt);
        }
      };
      attempt();
    });
  }
}

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(public name: string) {
    if (!FakeBroadcastChannel.channels.has(name)) {
      FakeBroadcastChannel.channels.set(name, new Set());
    }
    FakeBroadcastChannel.channels.get(name)!.add(this);
  }

  postMessage(data: unknown): void {
    for (const ch of FakeBroadcastChannel.channels.get(this.name) ?? []) {
      if (ch === this) continue; // real BroadcastChannel never loops back to the sender
      ch.onmessage?.({ data });
    }
  }

  close(): void {
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }

  static reset(): void {
    FakeBroadcastChannel.channels.clear();
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

// ─── Shared-connection guarantees (#252) ─────────────────────────────────────

describe("shared connection (#252)", () => {
  it("(a) N hook instances in one tab share exactly one EventSource", () => {
    const onEventA = vi.fn();
    const onEventB = vi.fn();
    const onEventAll = vi.fn();

    renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent: onEventA,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    renderHook(() =>
      useSessionStream({
        sessionId: "sess-B",
        onEvent: onEventB,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    renderHook(() =>
      useAllSessionsStream({
        enabled: true,
        onEvent: onEventAll,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );

    // Three hook instances (two session-scoped + one wildcard) all default to
    // the same shared URL — exactly one underlying EventSource, not three.
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it("(b) a per-session hook receives only its session's events on the shared stream", () => {
    const onEventA = vi.fn();
    const onEventB = vi.fn();

    renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent: onEventA,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    renderHook(() =>
      useSessionStream({
        sessionId: "sess-B",
        onEvent: onEventB,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    expect(MockEventSource.instances).toHaveLength(1);
    act(() => MockEventSource.latest().open());

    // An event scoped to sess-A only reaches the sess-A hook.
    act(() => {
      MockEventSource.latest().emit(
        "span.added",
        JSON.stringify({ type: "span.added", sessionId: "sess-A", seq: 1, at: "t" }),
      );
    });
    act(() => vi.advanceTimersByTime(1));
    expect(onEventA).toHaveBeenCalledTimes(1);
    expect(onEventB).toHaveBeenCalledTimes(0);

    // An event scoped to sess-B only reaches the sess-B hook.
    act(() => {
      MockEventSource.latest().emit(
        "span.added",
        JSON.stringify({ type: "span.added", sessionId: "sess-B", seq: 1, at: "t" }),
      );
    });
    act(() => vi.advanceTimersByTime(1));
    expect(onEventA).toHaveBeenCalledTimes(1);
    expect(onEventB).toHaveBeenCalledTimes(1);
  });

  it("(d) fallback status propagates to every subscriber of the shared stream", () => {
    const onEventA = vi.fn();
    const onEventB = vi.fn();
    const { result: resultA } = renderHook(() =>
      useSessionStream({
        sessionId: "sess-A",
        onEvent: onEventA,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    const { result: resultB } = renderHook(() =>
      useSessionStream({
        sessionId: "sess-B",
        onEvent: onEventB,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      }),
    );
    expect(MockEventSource.instances).toHaveLength(1);

    // 3 consecutive failures on the single shared EventSource...
    act(() => MockEventSource.latest().error());
    act(() => vi.advanceTimersByTime(1000));
    act(() => MockEventSource.latest().error());
    act(() => vi.advanceTimersByTime(2000));
    act(() => MockEventSource.latest().error());

    // ...flips every subscriber to 'fallback', not just the one that "owns" it.
    expect(resultA.current).toBe("fallback");
    expect(resultB.current).toBe("fallback");
  });

  it("(c) elects one leader across simulated tabs and hands off when it unsubscribes", async () => {
    FakeBroadcastChannel.reset();
    const sharedLocks = new FakeLockManager();

    vi.resetModules();
    const tabA = await import("../shared-event-source");
    vi.resetModules();
    const tabB = await import("../shared-event-source");

    const onEventA = vi.fn();
    const onStatusA = vi.fn();
    const unsubA = tabA.subscribeSharedStream({
      url: "/api/stream/sessions",
      eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      broadcastChannelCtor: FakeBroadcastChannel as unknown as typeof BroadcastChannel,
      locks: sharedLocks,
      onEvent: onEventA,
      onStatus: onStatusA,
    });

    // Tab A wins the lock synchronously (first requester, lock free) and
    // becomes leader — one EventSource opened.
    expect(MockEventSource.instances).toHaveLength(1);
    expect(tabA.subscribeSharedStream).not.toBe(tabB.subscribeSharedStream); // distinct module instances

    const onEventB = vi.fn();
    const onStatusB = vi.fn();
    const unsubB = tabB.subscribeSharedStream({
      url: "/api/stream/sessions",
      eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      broadcastChannelCtor: FakeBroadcastChannel as unknown as typeof BroadcastChannel,
      locks: sharedLocks,
      onEvent: onEventB,
      onStatus: onStatusB,
    });

    // Tab B lost the lock race — it's a follower, no second EventSource.
    expect(MockEventSource.instances).toHaveLength(1);

    // Events from the leader relay to the follower over the (fake) BroadcastChannel.
    act(() => MockEventSource.latest().open());
    act(() => {
      MockEventSource.latest().emit(
        "span.added",
        JSON.stringify({ type: "span.added", sessionId: "sess-A", seq: 1, at: "t" }),
      );
    });
    expect(onEventB).toHaveBeenCalledTimes(1);
    expect(onStatusB).toHaveBeenCalledWith("open");

    // Tab A (the leader) unsubscribes — releases the lock — tab B is granted
    // it and takes over, opening its own EventSource.
    unsubA();
    await flushMicrotasks();
    expect(MockEventSource.instances).toHaveLength(2);

    unsubB();
    await flushMicrotasks();
  });
});
