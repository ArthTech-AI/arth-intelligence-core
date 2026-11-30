/**
 * Integration tests for the SSE handler + ingestion publish wiring (M2.1 / #56).
 *
 * Requires a live PostgreSQL on localhost:5433.
 *
 * Coverage:
 *   - Ingest publishes the expected event sequence to the bus
 *   - /api/stream/sessions/:id streams events to a connected client
 *   - Resync header is emitted on connect
 *   - Per-session subscription does not receive other sessions' events
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";
import { app } from "../../server.js";
import { getEventBus, type ArthEvent } from "../../api/sse-bus.js";
import { getTestDbUrl } from "../test-db-url.js";

const TEST_URL = getTestDbUrl();
const RUN_ID = Date.now();

let client: postgres.Sql;

beforeAll(() => {
  client = postgres(TEST_URL);
});

afterAll(async () => {
  await client.end();
});

async function cleanupSession(sessionId: string): Promise<void> {
  await client`DELETE FROM session_segments WHERE session_id = ${sessionId}`;
  await client`DELETE FROM spans WHERE trace_id IN (SELECT trace_id FROM traces WHERE session_id = ${sessionId})`;
  await client`DELETE FROM traces WHERE session_id = ${sessionId}`;
}

function makeOtlpSpan(opts: {
  traceId: string;
  spanId: string;
  sessionId: string;
  startNs: number;
  endNs: number;
  name?: string;
}) {
  return {
    traceId: opts.traceId,
    spanId: opts.spanId,
    name: opts.name ?? "tool.use",
    startTimeUnixNano: String(opts.startNs),
    endTimeUnixNano: String(opts.endNs),
    attributes: [{ key: "event.type", value: { stringValue: "tool_use" } }],
    status: { code: 1 },
  };
}

function makeOtlpPayload(opts: {
  sessionId: string;
  spans: ReturnType<typeof makeOtlpSpan>[];
}) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-sse-test" } },
            { key: "session.id", value: { stringValue: opts.sessionId } },
            { key: "project.cwd", value: { stringValue: "/sse/test" } },
          ],
        },
        scopeSpans: [{ spans: opts.spans }],
      },
    ],
  };
}

async function ingest(payload: object): Promise<void> {
  const res = await app.request("/v1/traces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.status !== 202) throw new Error(`ingest failed ${res.status}`);
}

describe("M2.1 — ingestion publishes events to the bus", () => {
  beforeEach(() => {
    // Don't reset() — that would clear other tests' subscribers if parallel.
    // Each test uses a unique sessionId so seq counters don't collide.
  });

  it("publishes session.created + segment.opened + span.added + session.updated on first ingest", async () => {
    const sessionId = `sse-pub-${RUN_ID}`;
    await cleanupSession(sessionId);
    const bus = getEventBus();
    const received: ArthEvent[] = [];
    const off = bus.subscribeSession(sessionId, (e) => received.push(e));

    try {
      const baseNs = Date.now() * 1_000_000;
      await ingest(makeOtlpPayload({
        sessionId,
        spans: [makeOtlpSpan({
          traceId: `sse-pub-t-${RUN_ID}`,
          spanId: `sse-pub-s-${RUN_ID}`,
          sessionId,
          startNs: baseNs,
          endNs: baseNs + 1_000_000,
        })],
      }));

      // Allow microtask drain for post-commit publish
      await new Promise((r) => setTimeout(r, 50));

      const types = received.map((e) => e.type);
      expect(types).toContain("session.created");
      expect(types).toContain("segment.opened");
      expect(types).toContain("span.added");
      expect(types).toContain("session.updated");

      // Monotonic seq starting at 1
      const seqs = received.map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(seqs[0]).toBe(1);
    } finally {
      off();
      await cleanupSession(sessionId);
    }
  });

  it("does NOT publish session.created on the second batch for the same session", async () => {
    const sessionId = `sse-pub2-${RUN_ID}`;
    await cleanupSession(sessionId);
    const bus = getEventBus();

    try {
      const baseNs = Date.now() * 1_000_000;
      await ingest(makeOtlpPayload({
        sessionId,
        spans: [makeOtlpSpan({
          traceId: `sse-pub2-tA-${RUN_ID}`,
          spanId: `sse-pub2-sA-${RUN_ID}`,
          sessionId,
          startNs: baseNs,
          endNs: baseNs + 1_000_000,
        })],
      }));

      // Subscribe AFTER first batch — confirms second batch doesn't re-emit session.created
      const received: ArthEvent[] = [];
      const off = bus.subscribeSession(sessionId, (e) => received.push(e));

      await ingest(makeOtlpPayload({
        sessionId,
        spans: [makeOtlpSpan({
          traceId: `sse-pub2-tB-${RUN_ID}`,
          spanId: `sse-pub2-sB-${RUN_ID}`,
          sessionId,
          startNs: baseNs + 60_000_000_000, // +1 min
          endNs: baseNs + 60_001_000_000,
        })],
      }));
      await new Promise((r) => setTimeout(r, 50));

      const types = received.map((e) => e.type);
      expect(types).not.toContain("session.created");
      expect(types).toContain("span.added");
      off();
    } finally {
      await cleanupSession(sessionId);
    }
  });

  it("subscribeSession does not receive other sessions' events", async () => {
    const sessionA = `sse-iso-A-${RUN_ID}`;
    const sessionB = `sse-iso-B-${RUN_ID}`;
    await cleanupSession(sessionA);
    await cleanupSession(sessionB);
    const bus = getEventBus();
    const aReceived: ArthEvent[] = [];
    const off = bus.subscribeSession(sessionA, (e) => aReceived.push(e));

    try {
      const baseNs = Date.now() * 1_000_000;
      await ingest(makeOtlpPayload({
        sessionId: sessionB,
        spans: [makeOtlpSpan({
          traceId: `sse-iso-tB-${RUN_ID}`,
          spanId: `sse-iso-sB-${RUN_ID}`,
          sessionId: sessionB,
          startNs: baseNs,
          endNs: baseNs + 1_000_000,
        })],
      }));
      await new Promise((r) => setTimeout(r, 50));
      expect(aReceived).toHaveLength(0);
    } finally {
      off();
      await cleanupSession(sessionA);
      await cleanupSession(sessionB);
    }
  });
});

describe("M2.1 — /api/stream/sessions/:id handler", () => {
  // #252: resync is now only emitted when the client sends Last-Event-ID —
  // i.e. on a reconnect that may have missed events. A fresh connect (no
  // header) has the server-rendered initial snapshot already, so it gets no
  // resync message at all (see "does NOT emit a resync event on a fresh
  // connect (no Last-Event-ID)" below).
  it("emits a resync event on reconnect (Last-Event-ID sent) with currentSeq", async () => {
    const sessionId = `sse-resync-${RUN_ID}`;
    const res = await app.request(`/api/stream/sessions/${sessionId}`, {
      headers: { "Last-Event-ID": `${sessionId}:0` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const { value } = await reader.read();
    const chunk = decoder.decode(value);
    expect(chunk).toContain("event: resync");
    expect(chunk).toContain(`"sessionId":"${sessionId}"`);
    await reader.cancel();
  });

  it("does NOT emit a resync event on a fresh connect (no Last-Event-ID)", async () => {
    const sessionId = `sse-no-resync-${RUN_ID}`;
    await cleanupSession(sessionId);

    const res = await app.request(`/api/stream/sessions/${sessionId}`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Ingest triggers the first real write to the stream; since no resync
    // precedes it, the first chunk read must be the real event, not resync.
    const baseNs = Date.now() * 1_000_000;
    const ingestPromise = ingest(makeOtlpPayload({
      sessionId,
      spans: [makeOtlpSpan({
        traceId: `sse-no-resync-t-${RUN_ID}`,
        spanId: `sse-no-resync-s-${RUN_ID}`,
        sessionId,
        startNs: baseNs,
        endNs: baseNs + 1_000_000,
      })],
    }));

    let combined = "";
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !combined.includes("event:")) {
      const readPromise = reader.read();
      const timeout = new Promise<{ done: boolean; value: undefined }>((r) =>
        setTimeout(() => r({ done: true, value: undefined }), 200),
      );
      const { value } = (await Promise.race([readPromise, timeout])) as {
        done: boolean;
        value: Uint8Array | undefined;
      };
      if (value) combined += decoder.decode(value);
    }
    await ingestPromise;

    expect(combined).not.toContain("event: resync");
    await reader.cancel();
    await cleanupSession(sessionId);
  });

  it("streams a span.added event after ingest lands", async () => {
    const sessionId = `sse-stream-${RUN_ID}`;
    await cleanupSession(sessionId);

    const res = await app.request(`/api/stream/sessions/${sessionId}`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Ingest in the background
    const baseNs = Date.now() * 1_000_000;
    const ingestPromise = ingest(makeOtlpPayload({
      sessionId,
      spans: [makeOtlpSpan({
        traceId: `sse-stream-t-${RUN_ID}`,
        spanId: `sse-stream-s-${RUN_ID}`,
        sessionId,
        startNs: baseNs,
        endNs: baseNs + 1_000_000,
      })],
    }));

    // Read chunks until we see span.added or hit a 2s timeout
    let combined = "";
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !combined.includes("event: span.added")) {
      const readPromise = reader.read();
      const timeout = new Promise<{ done: boolean; value: undefined }>((r) =>
        setTimeout(() => r({ done: true, value: undefined }), 200),
      );
      const { value } = (await Promise.race([readPromise, timeout])) as {
        done: boolean;
        value: Uint8Array | undefined;
      };
      if (value) combined += decoder.decode(value);
    }
    await ingestPromise;

    expect(combined).toContain("event: span.added");
    expect(combined).toContain(`"sessionId":"${sessionId}"`);
    expect(combined).toMatch(/id: [^\n]+:\d+/); // sessionId:seq
    await reader.cancel();
    await cleanupSession(sessionId);
  });
});
