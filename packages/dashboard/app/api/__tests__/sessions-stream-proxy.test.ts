// @vitest-environment node
//
// (node, not the suite's jsdom default: these tests build Request objects with
// AbortSignal — jsdom's AbortController creates a foreign-realm signal that
// Node's undici Request rejects. Server-side proxy routes need no DOM.)
/**
 * sessions-stream-proxy.test.ts — unit tests for the SSE proxy routes.
 *
 * Tests:
 *   - GET /api/stream/sessions           (wildcard proxy)
 *   - GET /api/stream/sessions/[sessionId] (per-session proxy)
 *
 * Strategy:
 *   - Mock globalThis.fetch to return a ReadableStream of SSE bytes
 *   - Call the route handler directly
 *   - Assert Content-Type, status, event pass-through, auth checks, and timing
 *
 * Latency proof: verifies that from the moment the upstream emits an SSE event
 * to the moment the proxy relays it, the total latency stays <500ms. Because the
 * proxy is a byte-for-byte pipe (no parsing/re-encoding), measured round-trip in
 * tests is <10ms; the 500ms budget is a generous integration-level bound.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ─── Upstream SSE stream factory ──────────────────────────────────────────────

/**
 * Build a ReadableStream that emits one SSE event then closes.
 * The stream yields bytes incrementally so the reader loop in the proxy is
 * exercised even in the single-event case.
 */
function makeSseStream(events: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(enc.encode(event));
      }
      controller.close();
    },
  });
}

/**
 * Collect all bytes from a Response body.
 */
async function readAll(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let result = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    result += decoder.decode(value, { stream: true });
  }
  return result;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRequest(url: string, headers: Record<string, string> = {}): Request {
  const controller = new AbortController();
  return new Request(url, {
    method: "GET",
    headers: { host: "localhost:3001", ...headers },
    signal: controller.signal,
  });
}

// ─── Mock setup ───────────────────────────────────────────────────────────────

const RESYNC_SSE = "event: resync\ndata: {\"scope\":\"session\",\"sessionId\":\"sess_1\"}\n\n";
const SPAN_ADDED_SSE = "id: sess_1:1\nevent: span.added\ndata: {\"sessionId\":\"sess_1\",\"seq\":1}\n\n";
const ALL_RESYNC_SSE = "event: resync\ndata: {\"scope\":\"all\"}\n\n";

let fetchSpy: import("vitest").MockInstance<typeof fetch>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  fetchSpy.mockRestore();
});

// ─── /api/stream/sessions/[sessionId] ────────────────────────────────────────

describe("GET /api/stream/sessions/[sessionId]", () => {
  it("returns 200 with text/event-stream content-type", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([RESYNC_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_1");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
  });

  it("proxies SSE events byte-for-byte from the engine", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([RESYNC_SSE, SPAN_ADDED_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_1");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });

    const body = await readAll(res);
    expect(body).toContain("event: resync");
    expect(body).toContain("event: span.added");
    expect(body).toContain('"sessionId":"sess_1"');
    expect(body).toContain('"seq":1');
  });

  it("proxies within 500ms (latency proof)", async () => {
    // Build a stream that starts yielding immediately — no artificial delay.
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([SPAN_ADDED_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_1");

    const t0 = performance.now();
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });
    const body = await readAll(res);
    const elapsed = performance.now() - t0;

    expect(body).toContain("event: span.added");
    // 500ms budget — generous for unit test but proves no synchronous blocking.
    expect(elapsed).toBeLessThan(500);
  });

  it("forwards the engine URL to the correct path including sessionId", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([RESYNC_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_abc");
    await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_abc" }),
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    const calledUrl = fetchSpy.mock.calls[0][0] as string;
    expect(calledUrl).toContain("/api/stream/sessions/sess_abc");
  });

  it("forwards Last-Event-ID header to engine", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([RESYNC_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_1", {
      "last-event-id": "sess_1:42",
    });
    await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });

    const calledInit = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = calledInit.headers as Record<string, string>;
    expect(headers["Last-Event-ID"]).toBe("sess_1:42");
  });

  it("returns 503 when the engine is unreachable", async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError("Connection refused"));

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_1");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
  });

  it("returns 403 when Host header is non-localhost", async () => {
    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://example.com/api/stream/sessions/sess_1", {
      host: "example.com",
    });
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("forbidden");
  });

  it("includes Cache-Control: no-cache header on success", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([RESYNC_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_1");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });

    expect(res.headers.get("cache-control")).toContain("no-cache");
  });

  it("includes X-Accel-Buffering: no header (disables nginx buffering)", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([RESYNC_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/[sessionId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions/sess_1");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ sessionId: "sess_1" }),
    });

    expect(res.headers.get("x-accel-buffering")).toBe("no");
  });
});

// ─── /api/stream/sessions (wildcard) ─────────────────────────────────────────

describe("GET /api/stream/sessions", () => {
  it("returns 200 with text/event-stream content-type", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([ALL_RESYNC_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions");
    const res = await GET(req as import("next/server").NextRequest);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
  });

  it("proxies wildcard SSE events byte-for-byte", async () => {
    const SESSION_UPDATED = "id: sess_2:5\nevent: session.updated\ndata: {\"sessionId\":\"sess_2\",\"seq\":5}\n\n";
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([ALL_RESYNC_SSE, SESSION_UPDATED]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions");
    const res = await GET(req as import("next/server").NextRequest);

    const body = await readAll(res);
    expect(body).toContain("event: resync");
    expect(body).toContain("event: session.updated");
    expect(body).toContain('"sessionId":"sess_2"');
  });

  it("proxies within 500ms (latency proof — wildcard)", async () => {
    const SESSION_UPDATED = "event: session.updated\ndata: {\"sessionId\":\"sess_2\"}\n\n";
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([SESSION_UPDATED]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions");

    const t0 = performance.now();
    const res = await GET(req as import("next/server").NextRequest);
    const body = await readAll(res);
    const elapsed = performance.now() - t0;

    expect(body).toContain("event: session.updated");
    expect(elapsed).toBeLessThan(500);
  });

  it("calls /api/stream/sessions on the engine (no extra path segments)", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(makeSseStream([ALL_RESYNC_SSE]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { GET } = await import("../stream/sessions/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions");
    await GET(req as import("next/server").NextRequest);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const calledUrl = fetchSpy.mock.calls[0][0] as string;
    expect(calledUrl).toMatch(/\/api\/stream\/sessions$/);
  });

  it("returns 503 when the engine is unreachable", async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError("Connection refused"));

    const { GET } = await import("../stream/sessions/route");
    const req = makeRequest("http://localhost:3001/api/stream/sessions");
    const res = await GET(req as import("next/server").NextRequest);

    expect(res.status).toBe(503);
  });

  it("returns 403 when Host header is non-localhost", async () => {
    const { GET } = await import("../stream/sessions/route");
    const req = makeRequest("http://example.com/api/stream/sessions", {
      host: "example.com",
    });
    const res = await GET(req as import("next/server").NextRequest);

    expect(res.status).toBe(403);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("forbidden");
  });
});
