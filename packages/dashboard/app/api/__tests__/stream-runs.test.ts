// @vitest-environment node
//
// (node, not the suite's jsdom default: these tests build Request objects with
// AbortSignal — jsdom's AbortController creates a foreign-realm signal that
// Node's undici Request rejects. Server-side proxy routes need no DOM.)
/**
 * stream-runs.test.ts — unit tests for the in-process SSE route handlers.
 *
 * Tests:
 *   - GET /api/stream/runs/[runId]         (run detail stream)
 *   - GET /api/stream/projects/[projectId]/runs/stream  (project summary stream)
 *
 * Strategy:
 *   - Mock the bus via @/lib/runs-runtime
 *   - Collect bytes written to the ReadableStream
 *   - Assert SSE framing + event names + auth checks
 *
 * Note: ReadableStream.getReader() is used to consume the stream body since
 * these handlers return raw Response objects (not NextResponse).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Bus mock ─────────────────────────────────────────────────────────────────

type RunListener = (event: unknown) => void;
type SummaryListener = (summary: unknown) => void;

// The optional Claude Agent SDK: ready unless a test says otherwise.
const mockSdkReady = vi.fn(async () => true);

const mockBus = {
  currentSeq: vi.fn().mockReturnValue(0),
  subscribeRun: vi.fn(),
  subscribeProject: vi.fn(),
  publish: vi.fn(),
};

vi.mock("@/lib/runs-runtime", () => ({
  getRunEventBus: () => mockBus,
  getRunsRepo: () => ({}),
  getRunRunner: () => ({}),
  getRunControlQueue: () => ({}),
  ConcurrentRunError: class ConcurrentRunError extends Error {
    constructor(msg: string) { super(msg); this.name = "ConcurrentRunError"; }
  },
  MissingApiKeyError: class MissingApiKeyError extends Error {
    constructor() { super("missing key"); this.name = "MissingApiKeyError"; }
  },
  ClaudeAgentSdkMissingError: class ClaudeAgentSdkMissingError extends Error {
    constructor() { super("This local run needs the Claude Agent SDK. Install: docker exec arthai-intelligence arth-install-agent-sdk"); this.name = "ClaudeAgentSdkMissingError"; }
  },
  localRunSdkReady: () => mockSdkReady(),
  CLAUDE_AGENT_SDK_INSTALL_COMMAND: "docker exec arthai-intelligence arth-install-agent-sdk",
  InjectTooLongError: class InjectTooLongError extends Error {
    constructor(len: number) { super(`too long: ${len}`); this.name = "InjectTooLongError"; }
  },
  InjectRateLimitError: class InjectRateLimitError extends Error {
    constructor(total: number) { super(`rate limit: ${total}`); this.name = "InjectRateLimitError"; }
  },
  SkipDependencyError: class SkipDependencyError extends Error {
    constructor(_phase: string, _deps: string[]) { super("deps"); this.name = "SkipDependencyError"; }
  },
  ShipGateNotConfirmed: class ShipGateNotConfirmed extends Error {
    constructor() { super("not confirmed"); this.name = "ShipGateNotConfirmed"; }
  },
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRequest(url: string, headers: Record<string, string> = {}): Request {
  const controller = new AbortController();
  return new Request(url, {
    method: "GET",
    headers: { host: "localhost:3001", ...headers },
    signal: controller.signal,
  });
}

/**
 * Read N bytes from the stream body. Aborts the request signal after reading
 * `maxChunks` chunks so the stream does not block forever.
 */
async function readChunks(
  response: Response,
  maxChunks: number,
): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let result = "";
  let count = 0;
  while (count < maxChunks) {
    const { value, done } = await reader.read();
    if (done) break;
    result += decoder.decode(value, { stream: true });
    count++;
  }
  reader.cancel().catch(() => {/* ignore */});
  return result;
}

// ─── /api/stream/runs/[runId] ─────────────────────────────────────────────────

describe("GET /api/stream/runs/[runId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBus.currentSeq.mockReturnValue(3);
    // Default: subscribeRun captures the listener and returns a no-op unsubscribe.
    mockBus.subscribeRun.mockImplementation((_runId: string, listener: RunListener) => {
      // Store listener reference for later tests to invoke.
      (mockBus as Record<string, unknown>)._lastRunListener = listener;
      return () => { /* no-op unsubscribe */ };
    });
  });

  it("returns 200 with text/event-stream content-type", async () => {
    const { GET } = await import("../stream/runs/[runId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/runs/run_abc");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_abc" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
  });

  it("emits resync event as first SSE chunk with correct currentSeq", async () => {
    const { GET } = await import("../stream/runs/[runId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/runs/run_abc");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_abc" }),
    });
    const text = await readChunks(res, 1);
    expect(text).toContain("event: resync");
    expect(text).toContain('"currentSeq":3');
    expect(text).toContain('"runId":"run_abc"');
    expect(text).toContain('"scope":"run"');
  });

  it("emits SSE bytes when bus publishes an event", async () => {
    const { GET } = await import("../stream/runs/[runId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/runs/run_abc");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_abc" }),
    });

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Read the resync chunk first.
    await reader.read();

    // Publish an event via the captured listener.
    const listener = (mockBus as Record<string, unknown>)._lastRunListener as RunListener;
    listener({
      type: "run.phase.started",
      runId: "run_abc",
      seq: 1,
      at: "2024-01-01T00:00:00.000Z",
      phaseId: "rph_1",
      phase: "planning",
      phaseIdx: 0,
    });

    // Next chunk should contain the phase.started event.
    const { value } = await reader.read();
    const chunk = decoder.decode(value);
    expect(chunk).toContain("event: run.phase.started");
    expect(chunk).toContain('"runId":"run_abc"');
    expect(chunk).toContain('"seq":1');

    reader.cancel().catch(() => {/* ignore */});
  });

  it("calls subscribeRun with the correct runId", async () => {
    const { GET } = await import("../stream/runs/[runId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/runs/run_xyz");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_xyz" }),
    });
    // Consume stream so the ReadableStream start() executes.
    await readChunks(res, 1);
    expect(mockBus.subscribeRun).toHaveBeenCalledWith("run_xyz", expect.any(Function));
  });

  it("calls unsubscribe when the request signal aborts", async () => {
    const unsubscribeMock = vi.fn();
    mockBus.subscribeRun.mockReturnValue(unsubscribeMock);

    const controller = new AbortController();
    const req = new Request("http://localhost:3001/api/stream/runs/run_abc", {
      method: "GET",
      headers: { host: "localhost:3001" },
      signal: controller.signal,
    });

    const { GET } = await import("../stream/runs/[runId]/route");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_abc" }),
    });

    // Read one chunk so the stream is started.
    const reader = res.body!.getReader();
    await reader.read();

    // Abort the request — simulates client disconnect.
    controller.abort();

    // Give microtasks a turn to fire the cleanup callback.
    await new Promise((r) => setTimeout(r, 10));

    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
    reader.cancel().catch(() => {/* ignore */});
  });

  it("returns 403 when Host header is non-localhost", async () => {
    const { GET } = await import("../stream/runs/[runId]/route");
    const req = makeRequest("http://example.com/api/stream/runs/run_abc", {
      host: "example.com",
    });
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_abc" }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("forbidden");
  });

  it("allows access when Host header is missing (programmatic/test access)", async () => {
    const { GET } = await import("../stream/runs/[runId]/route");
    // Request with no host header.
    const controller = new AbortController();
    const req = new Request("http://localhost:3001/api/stream/runs/run_abc", {
      method: "GET",
      signal: controller.signal,
      // No host header.
    });
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_abc" }),
    });
    expect(res.status).toBe(200);
    controller.abort();
  });

  it("includes Cache-Control: no-cache header", async () => {
    const { GET } = await import("../stream/runs/[runId]/route");
    const req = makeRequest("http://localhost:3001/api/stream/runs/run_abc");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ runId: "run_abc" }),
    });
    expect(res.headers.get("cache-control")).toContain("no-cache");
  });
});

// ─── /api/stream/projects/[projectId]/runs/stream ────────────────────────────

describe("GET /api/stream/projects/[projectId]/runs/stream", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBus.subscribeProject.mockImplementation((_projectId: string, listener: SummaryListener) => {
      (mockBus as Record<string, unknown>)._lastProjectListener = listener;
      return () => { /* no-op unsubscribe */ };
    });
  });

  it("returns 200 with text/event-stream content-type", async () => {
    const { GET } = await import("../stream/projects/[projectId]/runs/stream/route");
    const req = makeRequest("http://localhost:3001/api/stream/projects/proj_1/runs/stream");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ projectId: "proj_1" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
  });

  it("emits resync event as first SSE chunk with projectId", async () => {
    const { GET } = await import("../stream/projects/[projectId]/runs/stream/route");
    const req = makeRequest("http://localhost:3001/api/stream/projects/proj_1/runs/stream");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ projectId: "proj_1" }),
    });
    const text = await readChunks(res, 1);
    expect(text).toContain("event: resync");
    expect(text).toContain('"projectId":"proj_1"');
    expect(text).toContain('"scope":"project"');
  });

  it("emits run.summary.updated event when bus publishes a summary", async () => {
    const { GET } = await import("../stream/projects/[projectId]/runs/stream/route");
    const req = makeRequest("http://localhost:3001/api/stream/projects/proj_1/runs/stream");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ projectId: "proj_1" }),
    });

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Read resync chunk.
    await reader.read();

    // Publish a summary via the captured listener.
    const listener = (mockBus as Record<string, unknown>)._lastProjectListener as SummaryListener;
    listener({
      runId: "run_abc",
      projectId: "proj_1",
      status: "running",
      currentPhase: "planning",
      costUsd: 0.01,
      updatedAt: "2024-01-01T00:00:00.000Z",
    });

    const { value } = await reader.read();
    const chunk = decoder.decode(value);
    expect(chunk).toContain("event: run.summary.updated");
    expect(chunk).toContain('"runId":"run_abc"');
    expect(chunk).toContain('"status":"running"');
    expect(chunk).toContain(`id: proj_1:run_abc:2024-01-01T00:00:00.000Z`);

    reader.cancel().catch(() => {/* ignore */});
  });

  it("returns 403 when Host header is non-localhost", async () => {
    const { GET } = await import("../stream/projects/[projectId]/runs/stream/route");
    const req = makeRequest("http://example.com/api/stream/projects/proj_1/runs/stream", {
      host: "example.com",
    });
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ projectId: "proj_1" }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("forbidden");
  });

  it("calls subscribeProject with the correct projectId", async () => {
    const { GET } = await import("../stream/projects/[projectId]/runs/stream/route");
    const req = makeRequest("http://localhost:3001/api/stream/projects/proj_99/runs/stream");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ projectId: "proj_99" }),
    });
    await readChunks(res, 1);
    expect(mockBus.subscribeProject).toHaveBeenCalledWith("proj_99", expect.any(Function));
  });

  it("calls unsubscribe when the request signal aborts", async () => {
    const unsubscribeMock = vi.fn();
    mockBus.subscribeProject.mockReturnValue(unsubscribeMock);

    const controller = new AbortController();
    const req = new Request("http://localhost:3001/api/stream/projects/proj_1/runs/stream", {
      method: "GET",
      headers: { host: "localhost:3001" },
      signal: controller.signal,
    });

    const { GET } = await import("../stream/projects/[projectId]/runs/stream/route");
    const res = await GET(req as import("next/server").NextRequest, {
      params: Promise.resolve({ projectId: "proj_1" }),
    });

    const reader = res.body!.getReader();
    await reader.read();

    controller.abort();
    await new Promise((r) => setTimeout(r, 10));

    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
    reader.cancel().catch(() => {/* ignore */});
  });
});
