/**
 * use-run-stream — vitest jsdom tests for the orchestrate-tab SSE hook.
 *
 * Strategy: synchronous tests only (mirror use-session-stream.test.tsx pattern).
 * Stub fetch as a no-op so the initial state fetch doesn't interfere.
 * Tests focus on EventSource lifecycle and event routing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useRunStream } from "../use-run-stream";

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

  emit(type: string, data: string, lastEventId?: string): void {
    this.listeners.get(type)?.forEach((fn) =>
      fn({ type, data, lastEventId: lastEventId ?? "" })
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
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 0) as unknown as number
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  // Stub fetch so it resolves synchronously (via queueMicrotask) without causing
  // re-renders during tests. The runState won't be populated but that's OK for
  // these tests which focus on EventSource lifecycle.
  vi.stubGlobal("fetch", () =>
    Promise.resolve({ ok: false, json: () => Promise.resolve({}) })
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("useRunStream", () => {
  it("stays disconnected and creates no EventSource when runId is null", () => {
    const { result } = renderHook(() =>
      useRunStream({
        runId: null,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );
    expect(result.current.isConnected).toBe(false);
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it("creates EventSource synchronously with runId in URL", () => {
    renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );
    expect(MockEventSource.instances.length).toBeGreaterThan(0);
    expect(MockEventSource.latest().url).toContain("run_abc");
  });

  it("transitions isConnected=true when open event fires", () => {
    const { result } = renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    expect(result.current.isConnected).toBe(false);
    act(() => { MockEventSource.latest().open(); });
    expect(result.current.isConnected).toBe(true);
  });

  it("collects run events delivered via named listeners (rAF-batched)", () => {
    const { result } = renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    act(() => { MockEventSource.latest().open(); });

    const eventData = JSON.stringify({
      type: "run.narration",
      runId: "run_abc",
      seq: 1,
      at: new Date().toISOString(),
      kind: "system",
      payload: { message: "Test narration" },
    });

    act(() => {
      MockEventSource.latest().emit("run.narration", eventData);
      vi.runAllTimers(); // flush rAF setTimeout(0) stubs
    });

    expect(result.current.events).toHaveLength(1);
    expect(result.current.events[0]?.type).toBe("run.narration");
  });

  it("DS-3: dispatches arth:run:blocking-event on run.question.opened", () => {
    const capturedTypes: string[] = [];
    window.addEventListener("arth:run:blocking-event", (e) => {
      capturedTypes.push((e as CustomEvent).detail.type as string);
    });

    renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    act(() => { MockEventSource.latest().open(); });

    const questionData = JSON.stringify({
      type: "run.question.opened",
      runId: "run_abc",
      seq: 2,
      at: new Date().toISOString(),
      questionId: "q1",
      question: "Should we proceed?",
      choices: null,
    });

    act(() => {
      MockEventSource.latest().emit("run.question.opened", questionData);
    });

    expect(capturedTypes).toContain("run.question.opened");
  });

  it("DS-3: dispatches arth:run:blocking-event on run.gate.requested", () => {
    const capturedTypes: string[] = [];
    window.addEventListener("arth:run:blocking-event", (e) => {
      capturedTypes.push((e as CustomEvent).detail.type as string);
    });

    renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    act(() => { MockEventSource.latest().open(); });

    const gateData = JSON.stringify({
      type: "run.gate.requested",
      runId: "run_abc",
      seq: 3,
      at: new Date().toISOString(),
      phaseId: "rph_1",
      gateType: "plan_approval",
    });

    act(() => {
      MockEventSource.latest().emit("run.gate.requested", gateData);
    });

    expect(capturedTypes).toContain("run.gate.requested");
  });

  it("reconnects with exponential backoff after error (1s first attempt)", () => {
    const { result } = renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    act(() => { MockEventSource.latest().open(); });
    expect(result.current.isConnected).toBe(true);

    act(() => { MockEventSource.latest().error(); });
    expect(result.current.isConnected).toBe(false);

    const countAfterError = MockEventSource.instances.length;

    // Advance past 1s backoff
    act(() => { vi.advanceTimersByTime(1100); });

    expect(MockEventSource.instances.length).toBeGreaterThan(countAfterError);
  });

  it("closes EventSource on unmount", () => {
    const { unmount } = renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    const es = MockEventSource.latest();
    unmount();
    expect(es.closed).toBe(true);
  });

  it("manual reconnect() increments reconnectToken and creates a new EventSource", () => {
    const { result } = renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    const countBefore = MockEventSource.instances.length;

    act(() => {
      result.current.reconnect();
    });

    // Reconnect triggers a new effect run → new EventSource
    expect(MockEventSource.instances.length).toBeGreaterThan(countBefore);
  });

  it("CRITICAL #1 (ATTACK-4): buffers events during resync and drains them after fetch resolves", async () => {
    // Stub fetch to resolve with openQuestions after a microtask delay
    let resolveFetch!: (value: unknown) => void;
    const fetchPromise = new Promise<unknown>((resolve) => { resolveFetch = resolve; });

    vi.stubGlobal("fetch", () =>
      fetchPromise.then(() => ({
        ok: true,
        json: () =>
          Promise.resolve({
            run: { status: "awaiting_user" },
            openQuestions: [{ id: "q1", question: "Proceed?" }],
            phases: [],
            lastNarration: null,
          }),
      }))
    );

    const { result } = renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    act(() => { MockEventSource.latest().open(); });

    const resyncData = JSON.stringify({ scope: "run", runId: "run_abc", currentSeq: 5, at: new Date().toISOString() });
    const phaseEventData = JSON.stringify({ type: "run.phase.started", runId: "run_abc", seq: 6, at: new Date().toISOString() });

    // Emit resync — this starts the fetch (which is pending)
    act(() => {
      MockEventSource.latest().emit("resync", resyncData);
    });

    // Immediately emit a phase_started event while fetch is still in flight
    act(() => {
      MockEventSource.latest().emit("run.phase.started", phaseEventData);
      vi.runAllTimers();
    });

    // At this point, fetch is still pending. openQuestions should NOT be set yet
    // (they come from the fetch), but the phase event should be buffered.
    // runState is null because the fetch hasn't resolved.
    expect(result.current.runState).toBeNull();

    // Resolve the fetch — this should set runState (with openQuestions) AND drain
    // the buffered phase event.
    await act(async () => {
      resolveFetch(undefined);
      // Multiple yields to let the async IIFE chain complete
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      vi.runAllTimers();
      await Promise.resolve();
      vi.runAllTimers();
    });

    // openQuestions must be populated from the REST response
    expect(result.current.runState?.openQuestions).toHaveLength(1);
    expect((result.current.runState?.openQuestions[0] as { id: string }).id).toBe("q1");

    // The buffered phase_started event must also have been processed
    const phaseEvents = result.current.events.filter((e) => e.type === "run.phase.started");
    expect(phaseEvents.length).toBeGreaterThan(0);
  });

  it("CRITICAL #1 (ATTACK-4): buffered events are processed in arrival order after drain", async () => {
    let resolveFetch!: (value: unknown) => void;
    const fetchPromise = new Promise<unknown>((resolve) => { resolveFetch = resolve; });

    vi.stubGlobal("fetch", () =>
      fetchPromise.then(() => ({
        ok: true,
        json: () =>
          Promise.resolve({
            run: { status: "running" },
            openQuestions: [],
            phases: [],
            lastNarration: null,
          }),
      }))
    );

    const { result } = renderHook(() =>
      useRunStream({
        runId: "run_abc",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    act(() => { MockEventSource.latest().open(); });

    // Trigger resync (starts fetch)
    act(() => {
      MockEventSource.latest().emit("resync", JSON.stringify({ scope: "run", runId: "run_abc", currentSeq: 1, at: new Date().toISOString() }));
    });

    // Emit 3 events while resync is pending — they should be buffered in order
    const seqs = [2, 3, 4];
    act(() => {
      for (const seq of seqs) {
        MockEventSource.latest().emit(
          "run.narration",
          JSON.stringify({ type: "run.narration", runId: "run_abc", seq, at: new Date().toISOString(), kind: "system", payload: { seq } })
        );
      }
    });

    // Resolve fetch, then drain buffered events
    await act(async () => {
      resolveFetch(undefined);
      // Multiple microtask yields to let the async IIFE complete:
      // fetchPromise resolves → fetch mock resolves → json() resolves → setRunState → drain queue
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      vi.runAllTimers();
      await Promise.resolve();
      vi.runAllTimers();
    });

    // All 3 buffered narration events should be in the events array (after drain)
    const narrationEvents = result.current.events.filter((e) => e.type === "run.narration");
    expect(narrationEvents.length).toBeGreaterThanOrEqual(3);
    // Verify arrival order: seq 2, 3, 4 (buffered events drained in order)
    const narrationSeqEvents = narrationEvents
      .filter((e) => (e as unknown as { payload?: { seq?: number } }).payload?.seq !== undefined)
      .map((e) => (e as unknown as { payload: { seq: number } }).payload.seq);
    expect(narrationSeqEvents).toEqual([2, 3, 4]);
  });

  // ─── HIGH #4: onEvent receives every event in a batch ───────────────────────

  it("HIGH #4: onEvent callback receives ALL events in a rAF batch, not just the last", () => {
    const received: string[] = [];
    const onEvent = vi.fn((event: { type: string }) => {
      received.push(event.type);
    });

    renderHook(() =>
      useRunStream({
        runId: "run_batch",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onEvent,
      })
    );

    const es = MockEventSource.latest();
    es.open();

    act(() => {
      // Emit two events in the same synchronous tick — they should be batched
      es.emit("run.phase.started", JSON.stringify({ runId: "run_batch", phaseId: "ph-1", phase: "planning", phaseIdx: 0 }));
      es.emit("run.question.opened", JSON.stringify({ runId: "run_batch", questionId: "q-1", phaseId: "ph-1", question: "Proceed?", choices: null, defaultChoice: null, expiresAt: null }));
      // Flush the rAF batch
      vi.runAllTimers();
    });

    // Both events must have been dispatched to onEvent
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(received).toContain("run.phase.started");
    expect(received).toContain("run.question.opened");
    // Order preserved: phase.started before question.opened
    expect(received.indexOf("run.phase.started")).toBeLessThan(received.indexOf("run.question.opened"));
  });

  it("HIGH #4: onEvent is called once per event even when multiple batches arrive", () => {
    const received: string[] = [];
    const onEvent = vi.fn((event: { type: string }) => {
      received.push(event.type);
    });

    renderHook(() =>
      useRunStream({
        runId: "run_multi",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        onEvent,
      })
    );

    const es = MockEventSource.latest();
    es.open();

    act(() => {
      es.emit("run.narration", JSON.stringify({ runId: "run_multi", phaseId: "ph-1", kind: "narrator", payload: { text: "Hello" }, narrationSeq: 1 }));
      vi.runAllTimers();
    });

    act(() => {
      es.emit("run.terminal", JSON.stringify({ runId: "run_multi", status: "completed", reason: null, costUsd: 0.5 }));
      vi.runAllTimers();
    });

    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(received).toContain("run.narration");
    expect(received).toContain("run.terminal");
  });

  // ─── #3: live interactive question card ─────────────────────────────────────

  it("#3: run.question.opened populates openQuestions live (no resync), answered removes it", () => {
    const { result } = renderHook(() =>
      useRunStream({
        runId: "run_q",
        streamUrl: (id) => `http://test/stream/${id}`,
        stateUrl: (id) => `/api/runs/${id}`,
        eventSourceCtor: MockEventSource as unknown as typeof EventSource,
      })
    );

    act(() => { MockEventSource.latest().open(); });

    // A question opens mid-run (the bug: this never reached runState.openQuestions).
    act(() => {
      MockEventSource.latest().emit(
        "run.question.opened",
        JSON.stringify({
          type: "run.question.opened", runId: "run_q", seq: 1, at: new Date().toISOString(),
          questionId: "q1", question: "Install agents?", choices: ["yes", "no"], defaultChoice: "yes",
        })
      );
      vi.runAllTimers();
    });

    expect(result.current.runState?.openQuestions).toHaveLength(1);
    expect((result.current.runState?.openQuestions[0] as { questionId: string }).questionId).toBe("q1");
    expect((result.current.runState?.openQuestions[0] as { question: string }).question).toBe("Install agents?");

    // Answering it removes the card.
    act(() => {
      MockEventSource.latest().emit(
        "run.question.answered",
        JSON.stringify({
          type: "run.question.answered", runId: "run_q", seq: 2, at: new Date().toISOString(),
          questionId: "q1", answer: "yes",
        })
      );
      vi.runAllTimers();
    });

    expect(result.current.runState?.openQuestions ?? []).toHaveLength(0);
  });
});
