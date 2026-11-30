/**
 * Characterization — server.ts end-to-end ingest contract.
 *
 * Pins the OBSERVABLE OTLP-ingest → DB-persist → SSE-emit → REST-readback contract BEFORE
 * the server.ts decomposition (tech-debt-god-objects.md US-1, gating US-2). This asserts the
 * behavior of the CURRENT code; if the decomposition (persistNormalized, segmenter, SSE bus,
 * REST handlers) changes any observable output, this test fails.
 *
 * Why `app` and not `startServer()`: `startServer()` binds a real port and its shutdown
 * handler calls `process.exit(0)` (server.ts:1850-1858), so it cannot be booted in-process
 * without killing the test runner — by design (server.ts:1819-1820: "Not called automatically
 * on import so test files can import `app` without binding a real port"). Every concern the
 * decomposition touches is reachable through the exported `app` (Hono); this test drives that
 * surface end-to-end across all four stages in one flow.
 *
 * Requires a live PostgreSQL on localhost:5433 (docker compose up -d from arth/).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { app, startServer } from "../server.js";
import { getEventBus, type ArthEvent } from "../api/sse-bus.js";
import { getTestDbUrl } from "./test-db-url.js";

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

function makeOtlpPayload(opts: { sessionId: string; traceId: string; spanId: string; startNs: number; endNs: number }) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-e2e-char-test" } },
            { key: "session.id", value: { stringValue: opts.sessionId } },
            { key: "project.cwd", value: { stringValue: "/e2e/char/test" } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: opts.traceId,
                spanId: opts.spanId,
                name: "tool.use",
                startTimeUnixNano: String(opts.startNs),
                endTimeUnixNano: String(opts.endNs),
                attributes: [{ key: "event.type", value: { stringValue: "tool_use" } }],
                status: { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("Characterization — server.ts ingest → persist → SSE → REST", () => {
  it("a single OTLP ingest persists trace/span/segment, emits the SSE sequence, and reads back over REST", async () => {
    const sessionId = `e2e-char-${RUN_ID}`;
    const traceId = `e2e-char-t-${RUN_ID}`;
    const spanId = `e2e-char-s-${RUN_ID}`;
    await cleanupSession(sessionId);

    // ── SSE: subscribe BEFORE ingest so we capture the post-commit publish ──
    const bus = getEventBus();
    const received: ArthEvent[] = [];
    const off = bus.subscribeSession(sessionId, (e) => received.push(e));

    try {
      const baseNs = Date.now() * 1_000_000;

      // ── Stage 1: OTLP ingest ──
      const ingestRes = await app.request("/v1/traces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeOtlpPayload({ sessionId, traceId, spanId, startNs: baseNs, endNs: baseNs + 1_000_000 })),
      });
      expect(ingestRes.status).toBe(202);

      // Allow the post-commit publish microtask to drain.
      await new Promise((r) => setTimeout(r, 50));

      // ── Stage 2: SSE emission contract ──
      const sseTypes = received.map((e) => e.type);
      expect(sseTypes).toContain("session.created");
      expect(sseTypes).toContain("segment.opened");
      expect(sseTypes).toContain("span.added");
      expect(sseTypes).toContain("session.updated");
      // seq is monotonic and 1-based on a fresh session.
      const seqs = received.map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(seqs[0]).toBe(1);

      // ── Stage 3: DB persistence contract ──
      const traceRows = await client`SELECT trace_id, session_id FROM traces WHERE trace_id = ${traceId}`;
      expect(traceRows).toHaveLength(1);
      expect(traceRows[0]!["session_id"]).toBe(sessionId);

      const spanRows = await client`SELECT span_id FROM spans WHERE trace_id = ${traceId}`;
      expect(spanRows.map((r) => r["span_id"])).toContain(spanId);

      const segRows = await client`SELECT id FROM session_segments WHERE session_id = ${sessionId}`;
      expect(segRows.length).toBeGreaterThanOrEqual(1);

      // ── Stage 4: REST read-back contract ──
      const traceRes = await app.request(`/api/traces/${traceId}`);
      expect(traceRes.status).toBe(200);
      const traceBody = (await traceRes.json()) as { traceId: string; sessionId: string };
      expect(traceBody.traceId).toBe(traceId);
      expect(traceBody.sessionId).toBe(sessionId);

      const spansRes = await app.request(`/api/traces/${traceId}/spans`);
      expect(spansRes.status).toBe(200);
      const spansBody = (await spansRes.json()) as Array<{ spanId: string }>;
      expect(spansBody.some((s) => s.spanId === spanId)).toBe(true);
    } finally {
      off();
      await cleanupSession(sessionId);
    }
  });

  it("re-ingesting the same session does NOT re-emit session.created (idempotent session create)", async () => {
    const sessionId = `e2e-char-idem-${RUN_ID}`;
    const baseNs = Date.now() * 1_000_000;
    await cleanupSession(sessionId);
    const bus = getEventBus();

    try {
      // First batch establishes the session.
      await app.request("/v1/traces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          makeOtlpPayload({ sessionId, traceId: `idem-tA-${RUN_ID}`, spanId: `idem-sA-${RUN_ID}`, startNs: baseNs, endNs: baseNs + 1_000_000 }),
        ),
      });

      // Subscribe AFTER the first batch, then ingest a second batch.
      const received: ArthEvent[] = [];
      const off = bus.subscribeSession(sessionId, (e) => received.push(e));
      await app.request("/v1/traces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          makeOtlpPayload({
            sessionId,
            traceId: `idem-tB-${RUN_ID}`,
            spanId: `idem-sB-${RUN_ID}`,
            startNs: baseNs + 60_000_000_000,
            endNs: baseNs + 60_001_000_000,
          }),
        ),
      });
      await new Promise((r) => setTimeout(r, 50));

      const sseTypes = received.map((e) => e.type);
      expect(sseTypes).not.toContain("session.created");
      expect(sseTypes).toContain("span.added");
      off();
    } finally {
      await cleanupSession(sessionId);
    }
  });

  it("pins the entry-point contract: `app` is usable without booting a port; `startServer` is the explicit boot", async () => {
    // Importing the module must NOT bind a port — `app` answers in-process.
    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    // startServer is the explicit, separate boot entry (binds a port + workers); never auto-called.
    expect(typeof startServer).toBe("function");
  });
});
