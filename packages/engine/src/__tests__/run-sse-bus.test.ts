/**
 * Unit tests for RunEventBus (orchestrate-tab Phase 1).
 *
 * Mirrors sse-bus.test.ts shape exactly.
 *
 * Covers:
 *   T-U-1  Monotonic seq per runId
 *   T-U-2  Seq is independent per runId
 *   T-U-3  currentSeq returns 0 for unknown runId
 *   T-U-4  at is a valid ISO8601 timestamp
 *   T-U-5  subscribeRun only fires for matching runId (isolation: run A ≠ run B)
 *   T-U-6  subscribeProject fires on publishSummary for matching projectId
 *   T-U-7  Wildcard (project channel) does NOT receive per-run events
 *   T-U-8  Unsubscribe stops further events (no leak after many cycles)
 *   T-U-9  Multiple subscribers each receive events independently
 *   T-U-10 Last-Event-ID resume: currentSeq exposed for reconnect
 *   T-U-11 reset() clears all listeners and seq state
 *   T-U-12 listenerCount per runId and per projectId
 */

import { describe, it, expect, beforeEach } from "vitest";
import { RunEventBus } from "../api/run-sse-bus.js";
import type { RunEvent, RunSummaryUpdate } from "../api/run-sse-bus.js";

let bus: RunEventBus;

beforeEach(() => {
  bus = new RunEventBus();
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makePhaseStarted(runId: string, phaseId = "rph_1"): Omit<import("../api/run-sse-bus.js").RunPhaseStartedEvent, "seq" | "at"> {
  return {
    type: "run.phase.started",
    runId,
    phaseId,
    phase: "planning",
    phaseIdx: 0,
  };
}

function makeSummary(runId: string, projectId: string): RunSummaryUpdate {
  return {
    runId,
    projectId,
    status: "running",
    currentPhase: "planning",
    costUsd: 0,
    updatedAt: new Date().toISOString(),
  };
}

// ─── T-U-1..T-U-4: Seq assignment ────────────────────────────────────────────

describe("RunEventBus — seq assignment", () => {
  it("T-U-1: assigns monotonic seq per runId starting at 1", () => {
    const e1 = bus.publish(makePhaseStarted("run-A"));
    const e2 = bus.publish({ type: "run.phase.ended", runId: "run-A", phaseId: "rph_1", phase: "planning", phaseIdx: 0, status: "completed", durationMs: 1000, costUsd: 0.01 });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
  });

  it("T-U-2: seq is independent per runId", () => {
    bus.publish(makePhaseStarted("run-A"));
    bus.publish(makePhaseStarted("run-A"));
    const eB = bus.publish(makePhaseStarted("run-B"));
    expect(eB.seq).toBe(1);
    expect(bus.currentSeq("run-A")).toBe(2);
    expect(bus.currentSeq("run-B")).toBe(1);
  });

  it("T-U-3: currentSeq returns 0 for runs with no events", () => {
    expect(bus.currentSeq("never-published")).toBe(0);
  });

  it("T-U-4: stamps `at` with a valid ISO8601 timestamp", () => {
    const e = bus.publish(makePhaseStarted("run-A"));
    expect(() => new Date(e.at).toISOString()).not.toThrow();
    expect(new Date(e.at).toISOString()).toBe(e.at);
  });
});

// ─── T-U-5..T-U-9: Subscription scoping ──────────────────────────────────────

describe("RunEventBus — subscription scoping", () => {
  it("T-U-5: subscribeRun only fires for matching runId (run-A events don't reach run-B subscriber)", () => {
    const receivedByA: RunEvent[] = [];
    const receivedByB: RunEvent[] = [];
    bus.subscribeRun("run-A", (e) => receivedByA.push(e));
    bus.subscribeRun("run-B", (e) => receivedByB.push(e));

    bus.publish(makePhaseStarted("run-A"));
    bus.publish(makePhaseStarted("run-B"));
    bus.publish(makePhaseStarted("run-A"));

    expect(receivedByA).toHaveLength(2);
    expect(receivedByB).toHaveLength(1);
    expect(receivedByA.every((e) => e.runId === "run-A")).toBe(true);
    expect(receivedByB.every((e) => e.runId === "run-B")).toBe(true);
  });

  it("T-U-BUS-3: subscribeProject(projectId) receives summary events for that project's runs only", () => {
    const summaries: RunSummaryUpdate[] = [];
    bus.subscribeProject("proj-X", (s) => summaries.push(s));

    bus.publishSummary("proj-X", makeSummary("run-1", "proj-X"));
    bus.publishSummary("proj-X", makeSummary("run-2", "proj-X"));
    bus.publishSummary("proj-Y", makeSummary("run-3", "proj-Y")); // different project

    expect(summaries).toHaveLength(2);
    expect(summaries.every((s) => s.projectId === "proj-X")).toBe(true);
  });

  it("T-U-7: project channel does NOT receive per-run events (publish() only emits to run channel)", () => {
    const summaries: RunSummaryUpdate[] = [];
    bus.subscribeProject("proj-X", (s) => summaries.push(s));

    // publish() goes to run channel only
    bus.publish(makePhaseStarted("run-A"));

    expect(summaries).toHaveLength(0);
  });

  it("T-U-8: unsubscribe stops further events (no leak after 1000 cycles)", () => {
    const received: RunEvent[] = [];
    const unsubscribe = bus.subscribeRun("run-A", (e) => received.push(e));

    bus.publish(makePhaseStarted("run-A")); // 1 before unsub
    unsubscribe();

    for (let i = 0; i < 1000; i++) {
      bus.publish(makePhaseStarted("run-A"));
    }

    expect(received).toHaveLength(1); // only the pre-unsub event
    expect(bus.listenerCount("run-A")).toBe(0);
  });

  it("T-U-9: multiple subscribers each receive events independently", () => {
    const a: RunEvent[] = [];
    const b: RunEvent[] = [];
    bus.subscribeRun("run-X", (e) => a.push(e));
    bus.subscribeRun("run-X", (e) => b.push(e));
    bus.publish(makePhaseStarted("run-X"));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0].seq).toBe(b[0].seq);
  });
});

// ─── T-U-10: Last-Event-ID reconnect ──────────────────────────────────────────

describe("RunEventBus — Last-Event-ID resume support", () => {
  it("T-U-10: currentSeq reflects published event count for reconnect logic", () => {
    expect(bus.currentSeq("run-A")).toBe(0); // no events

    bus.publish(makePhaseStarted("run-A"));
    bus.publish(makePhaseStarted("run-A"));
    bus.publish(makePhaseStarted("run-A"));

    // SSE handler uses currentSeq to populate the resync event with the
    // current watermark so reconnecting clients know how far behind they are.
    expect(bus.currentSeq("run-A")).toBe(3);

    // Simulate reconnect: client was at seq=2, sees currentSeq=3, fetches delta
    const seqAtReconnect = bus.currentSeq("run-A");
    expect(seqAtReconnect - 2).toBe(1); // 1 missed event
  });
});

// ─── T-U-11: reset() ──────────────────────────────────────────────────────────

describe("RunEventBus — reset", () => {
  it("T-U-11: clears all listeners and seq state", () => {
    const received: RunEvent[] = [];
    bus.subscribeRun("run-A", (e) => received.push(e));
    bus.publish(makePhaseStarted("run-A"));
    expect(received).toHaveLength(1);
    expect(bus.currentSeq("run-A")).toBe(1);

    bus.reset();

    expect(bus.currentSeq("run-A")).toBe(0);
    expect(bus.listenerCount("run-A")).toBe(0);

    // Publishing after reset does NOT fire old listener
    bus.publish(makePhaseStarted("run-A"));
    expect(received).toHaveLength(1); // still 1
  });
});

// ─── T-U-12: listenerCount ────────────────────────────────────────────────────

describe("RunEventBus — listenerCount", () => {
  it("T-U-12a: reports per-run listener count", () => {
    expect(bus.listenerCount("run-A")).toBe(0);
    const off = bus.subscribeRun("run-A", () => {});
    expect(bus.listenerCount("run-A")).toBe(1);
    bus.subscribeRun("run-A", () => {});
    expect(bus.listenerCount("run-A")).toBe(2);
    off();
    expect(bus.listenerCount("run-A")).toBe(1);
  });

  it("T-U-12b: reports per-project listener count", () => {
    expect(bus.listenerCount(undefined, "proj-X")).toBe(0);
    const off = bus.subscribeProject("proj-X", () => {});
    expect(bus.listenerCount(undefined, "proj-X")).toBe(1);
    off();
    expect(bus.listenerCount(undefined, "proj-X")).toBe(0);
  });
});

// ─── Narration kind coverage (DS-15: auxiliary kind) ─────────────────────────

describe("RunEventBus — narration event kinds", () => {
  it("publishes run.narration with 'auxiliary' kind (DS-15)", () => {
    const received: RunEvent[] = [];
    bus.subscribeRun("run-A", (e) => received.push(e));

    bus.publish({
      type: "run.narration",
      runId: "run-A",
      phaseId: "rph_1",
      kind: "auxiliary",
      payload: { severity: "HIGH", finding: "test finding" },
      narrationSeq: 1,
    });

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe("run.narration");
    if (received[0].type === "run.narration") {
      expect(received[0].kind).toBe("auxiliary");
    }
  });

  it("publishes run.plan.amended event (DS-14)", () => {
    const received: RunEvent[] = [];
    bus.subscribeRun("run-A", (e) => received.push(e));

    bus.publish({
      type: "run.plan.amended",
      runId: "run-A",
      scopeHashBefore: "abc123",
      scopeHashAfter: "def456",
      affectedPhases: ["implement", "qa"],
      diffSummary: "Updated architecture decision",
    });

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe("run.plan.amended");
  });

  it("publishes resync event (DS-9: plumbing not a card variant)", () => {
    const received: RunEvent[] = [];
    bus.subscribeRun("run-A", (e) => received.push(e));

    bus.publish({
      type: "resync",
      runId: "run-A",
      scope: "run",
      currentSeq: 42,
    });

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe("resync");
  });
});
