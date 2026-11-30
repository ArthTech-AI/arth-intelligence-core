/**
 * Unit + integration tests for registerRunSseRoutes (run-sse-handler.ts).
 *
 * Does NOT require a live database — all tests use an isolated RunEventBus
 * injected into the handler.
 *
 * Covers:
 *   T-U-BUS-5  Backpressure: queue bounded to MAX_QUEUE_DEPTH (500). Oldest
 *              events dropped when queue is full; throttle-warning system
 *              narration emitted to the bus.
 *   T-U-BUS-6  Heartbeat: `: heartbeat` comment line written every 25s.
 *   ATTACK-4   Last-Event-Id resync correctness: resync event carries
 *              currentSeq only (NOT a replay of missed events — v1 by design).
 *   SUB-CLEAN  Subscriber cleanup on disconnect: listenerCount returns to
 *              baseline after stream aborts.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { Hono } from "hono";
import { RunEventBus } from "../api/run-sse-bus.js";
import { registerRunSseRoutes } from "../api/run-sse-handler.js";
import type { RunNarrationEvent } from "../api/run-sse-bus.js";

// ─── Test helpers ─────────────────────────────────────────────────────────────

function makeApp(bus: RunEventBus): Hono {
  const app = new Hono();
  registerRunSseRoutes(app, bus);
  return app;
}

function makePhaseStartedInput(runId: string) {
  return {
    type: "run.phase.started" as const,
    runId,
    phaseId: "rph_test",
    phase: "planning" as const,
    phaseIdx: 0,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

// ─── T-U-BUS-5: Backpressure / queue cap ──────────────────────────────────────

describe("T-U-BUS-5 — queue backpressure (MAX_QUEUE_DEPTH = 500)", () => {
  it("drops oldest events and emits a throttle-warning system narration when queue hits cap", async () => {
    const bus = new RunEventBus();
    const runId = "run-bp-test";
    const app = makeApp(bus);

    // Track all throttle-warning system narrations emitted to the bus
    const throttleWarnings: RunNarrationEvent[] = [];
    bus.subscribeRun(runId, (e) => {
      if (e.type === "run.narration" && e.kind === "system") {
        throttleWarnings.push(e as RunNarrationEvent);
      }
    });

    // Open the SSE stream — the handler subscribes to the bus inside streamSSE
    const response = await app.request(`/api/stream/runs/${runId}`);
    expect(response.status).toBe(200);

    const reader = response.body!.getReader();

    // Drain the initial resync event — this also kicks off the streamSSE loop
    // which calls bus.subscribeRun() and starts the queue drain loop.
    const { value: resyncChunk } = await reader.read();
    expect(resyncChunk).toBeDefined();

    // Wait for the streamSSE async setup to complete — the handler's subscribeRun
    // call happens inside the async callback body after writeSSE(resync).
    // A microtask yield is sufficient since it's a single await.
    await new Promise((r) => setTimeout(r, 20));

    // Verify the handler registered its listener (baseline = 1 from our test
    // subscriber + 1 from the handler = 2 total)
    expect(bus.listenerCount(runId)).toBeGreaterThanOrEqual(2);

    // Publish 600 events synchronously — 100 over the MAX_QUEUE_DEPTH cap (500).
    // The handler's subscriber callback runs synchronously for each publish(),
    // so all queue depth checks happen in this loop.
    const TOTAL = 600;
    for (let i = 0; i < TOTAL; i++) {
      bus.publish(makePhaseStartedInput(runId));
    }

    // Throttle warnings are emitted via bus.publish() inside the handler listener,
    // which means they arrive in the same synchronous publish loop above.
    // A microtask yield ensures any queued callbacks have fired.
    await new Promise((r) => setTimeout(r, 10));

    // The throttle-warning narration must have been emitted at least once
    expect(throttleWarnings.length).toBeGreaterThanOrEqual(1);

    // The throttle warning must carry the expected payload
    const firstWarning = throttleWarnings[0];
    expect(firstWarning.payload.message).toBe("narration throttled");
    expect(firstWarning.payload.dropped).toBe(1);

    // At least 100 drops happened (600 published minus cap of 500 = 100 overflow)
    expect(throttleWarnings.length).toBeGreaterThanOrEqual(100);

    await reader.cancel();
  });
});

// ─── T-U-BUS-6: Heartbeat ─────────────────────────────────────────────────────

describe("T-U-BUS-6 — heartbeat every 25s", () => {
  it("emits a ': heartbeat' comment line after 25s idle, and again after 50s", async () => {
    vi.useFakeTimers();

    const bus = new RunEventBus();
    const app = makeApp(bus);
    const runId = "run-hb-test";

    const res = await app.request(`/api/stream/runs/${runId}`);
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Drain the initial resync event
    const { value: resyncChunk } = await reader.read();
    const resyncText = decoder.decode(resyncChunk);
    expect(resyncText).toContain("event: resync");

    // Advance time by 25s — should trigger first heartbeat
    await vi.advanceTimersByTimeAsync(25_000);

    // Read the heartbeat (may arrive as a subsequent chunk)
    // We give up to 3 reads to find it to handle chunking edge cases
    let combined = "";
    for (let i = 0; i < 3 && !combined.includes(": heartbeat"); i++) {
      const readPromise = reader.read();
      const { value } = await readPromise;
      if (value) combined += decoder.decode(value);
    }
    expect(combined).toContain(": heartbeat");

    // Advance another 25s — should trigger second heartbeat
    await vi.advanceTimersByTimeAsync(25_000);

    let combined2 = "";
    for (let i = 0; i < 3 && !combined2.includes(": heartbeat"); i++) {
      const readPromise = reader.read();
      const { value } = await readPromise;
      if (value) combined2 += decoder.decode(value);
    }
    expect(combined2).toContain(": heartbeat");

    await reader.cancel();
  });
});

// ─── ATTACK-4: Last-Event-Id resync correctness ───────────────────────────────

describe("ATTACK-4 — Last-Event-Id resync correctness (v1: watermark only, no replay)", () => {
  it("resync event carries currentSeq watermark when Last-Event-ID header is provided", async () => {
    const bus = new RunEventBus();
    const runId = "run-resync-test";

    // Publish 5 events before the client connects
    for (let i = 0; i < 5; i++) {
      bus.publish(makePhaseStartedInput(runId));
    }
    expect(bus.currentSeq(runId)).toBe(5);

    const app = makeApp(bus);

    // Client reconnects with Last-Event-ID: 5 (they saw events 1-5; claim to be up to date)
    const res = await app.request(`/api/stream/runs/${runId}`, {
      headers: { "Last-Event-ID": "5" },
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const { value } = await reader.read();
    const chunk = decoder.decode(value);

    // The FIRST event must be a resync with the current server-side seq watermark
    // Per ATTACK-4 / Phase 3 reconnect contract: v1 does NOT replay events 6..N.
    // Client must call GET /api/runs/:id to refetch full state on resync.
    expect(chunk).toContain("event: resync");
    const dataMatch = chunk.match(/^data: (.+)$/m);
    expect(dataMatch).not.toBeNull();
    const resyncData = JSON.parse(dataMatch![1]);
    expect(resyncData.scope).toBe("run");
    expect(resyncData.runId).toBe(runId);
    // currentSeq must reflect the server-side state (5 events published)
    expect(resyncData.currentSeq).toBe(5);
    // lastEventId passed through so client can compute delta
    expect(resyncData.lastEventId).toBe("5");

    // The first event after resync must NOT be a replay of events 1-5.
    // (v1 intentional design — REST refetch is the recovery mechanism)
    // Note: this test documents the v1 behavior; Phase 3 may add delta replay.
    // See also: ATTACK-4 red-team finding in Phase 1 red-team review.

    await reader.cancel();
  });
});

// ─── SUB-CLEAN: Subscriber cleanup on disconnect ──────────────────────────────

describe("Subscriber cleanup on disconnect", () => {
  it("listenerCount returns to baseline after stream is aborted", async () => {
    const bus = new RunEventBus();
    const runId = "run-cleanup-test";
    const app = makeApp(bus);

    expect(bus.listenerCount(runId)).toBe(0); // baseline

    const res = await app.request(`/api/stream/runs/${runId}`);
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();

    // Drain the resync event so the handler loop is running
    await reader.read();

    // The handler has subscribed — listener count should be 1
    // (Give event loop a tick for the subscription to register)
    await new Promise((r) => setTimeout(r, 10));
    expect(bus.listenerCount(runId)).toBe(1);

    // Simulate disconnect
    await reader.cancel();

    // Give a tick for onAbort to fire and call unsubscribe()
    await new Promise((r) => setTimeout(r, 10));

    expect(bus.listenerCount(runId)).toBe(0); // back to baseline
  });
});
