/**
 * Unit tests for ArthEventBus (M2.1 / #56).
 *
 * Covers: monotonic seq per session, scoped vs wildcard subscription,
 * unsubscribe behavior, listener counting.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { ArthEventBus } from "../api/sse-bus.js";
import type { ArthEvent } from "../api/sse-bus.js";

let bus: ArthEventBus;

beforeEach(() => {
  bus = new ArthEventBus();
});

describe("ArthEventBus — seq assignment", () => {
  it("assigns monotonic seq per session starting at 1", () => {
    const e1 = bus.publish({
      type: "session.created",
      sessionId: "sess-A",
      projectId: "/p",
      segmentId: "seg-1",
    });
    const e2 = bus.publish({
      type: "segment.opened",
      sessionId: "sess-A",
      segmentId: "seg-1",
      segmentIdx: 0,
      startedAt: new Date().toISOString(),
      boundaryReason: "session_start",
      projectId: "/p",
    });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
  });

  it("seq is independent per session", () => {
    bus.publish({
      type: "session.created",
      sessionId: "sess-A",
      projectId: null,
      segmentId: "seg-A",
    });
    const eB = bus.publish({
      type: "session.created",
      sessionId: "sess-B",
      projectId: null,
      segmentId: "seg-B",
    });
    expect(eB.seq).toBe(1);
    expect(bus.currentSeq("sess-A")).toBe(1);
    expect(bus.currentSeq("sess-B")).toBe(1);
  });

  it("currentSeq returns 0 for sessions with no events", () => {
    expect(bus.currentSeq("never-published")).toBe(0);
  });

  it("stamps `at` with an ISO8601 timestamp", () => {
    const e = bus.publish({
      type: "session.created",
      sessionId: "sess-A",
      projectId: null,
      segmentId: "seg-1",
    });
    expect(() => new Date(e.at).toISOString()).not.toThrow();
    expect(new Date(e.at).toISOString()).toBe(e.at);
  });
});

describe("ArthEventBus — subscription scoping", () => {
  it("subscribeSession only fires for matching sessionId", () => {
    const received: ArthEvent[] = [];
    bus.subscribeSession("sess-A", (e) => received.push(e));
    bus.publish({ type: "session.created", sessionId: "sess-A", projectId: null, segmentId: "x" });
    bus.publish({ type: "session.created", sessionId: "sess-B", projectId: null, segmentId: "y" });
    expect(received).toHaveLength(1);
    expect(received[0].sessionId).toBe("sess-A");
  });

  it("subscribeAll fires for every session", () => {
    const received: ArthEvent[] = [];
    bus.subscribeAll((e) => received.push(e));
    bus.publish({ type: "session.created", sessionId: "sess-A", projectId: null, segmentId: "x" });
    bus.publish({ type: "session.created", sessionId: "sess-B", projectId: null, segmentId: "y" });
    expect(received).toHaveLength(2);
  });

  it("unsubscribe stops further events", () => {
    const received: ArthEvent[] = [];
    const unsubscribe = bus.subscribeSession("sess-A", (e) => received.push(e));
    bus.publish({ type: "session.created", sessionId: "sess-A", projectId: null, segmentId: "x" });
    unsubscribe();
    bus.publish({ type: "session.created", sessionId: "sess-A", projectId: null, segmentId: "y" });
    expect(received).toHaveLength(1);
  });

  it("multiple subscribers each receive events independently", () => {
    const a: ArthEvent[] = [];
    const b: ArthEvent[] = [];
    bus.subscribeSession("sess-X", (e) => a.push(e));
    bus.subscribeSession("sess-X", (e) => b.push(e));
    bus.publish({ type: "session.created", sessionId: "sess-X", projectId: null, segmentId: "x" });
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
  });
});

describe("ArthEventBus — listenerCount", () => {
  it("reports per-session listener count", () => {
    expect(bus.listenerCount("sess-A")).toBe(0);
    const off = bus.subscribeSession("sess-A", () => {});
    expect(bus.listenerCount("sess-A")).toBe(1);
    bus.subscribeSession("sess-A", () => {});
    expect(bus.listenerCount("sess-A")).toBe(2);
    off();
    expect(bus.listenerCount("sess-A")).toBe(1);
  });

  it("reports wildcard listener count", () => {
    expect(bus.listenerCount()).toBe(0);
    bus.subscribeAll(() => {});
    expect(bus.listenerCount()).toBe(1);
  });
});

describe("ArthEventBus — reset", () => {
  it("clears all listeners and seq state", () => {
    const received: ArthEvent[] = [];
    bus.subscribeAll((e) => received.push(e));
    bus.publish({ type: "session.created", sessionId: "sess-A", projectId: null, segmentId: "x" });
    expect(received).toHaveLength(1);
    expect(bus.currentSeq("sess-A")).toBe(1);
    bus.reset();
    expect(bus.currentSeq("sess-A")).toBe(0);
    expect(bus.listenerCount()).toBe(0);
    bus.publish({ type: "session.created", sessionId: "sess-A", projectId: null, segmentId: "y" });
    expect(received).toHaveLength(1); // listener was cleared, no new events
  });
});
