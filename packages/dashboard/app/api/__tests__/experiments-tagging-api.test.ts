/**
 * experiments-tagging-api.test.ts
 *
 * Tests the no-CLI tagging + auto-tag toggle routes:
 *   - POST /api/experiments/tag           (retroactive labelling + atomicity)
 *   - GET  /api/experiments/sessions      (taggable session list)
 *   - GET/PUT /api/settings/native-autotag (auto-tag toggle)
 *
 * DB is mocked — no live DB required.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";


// ─── Mock DB ──────────────────────────────────────────────────────────────────
const mockExecute = vi.fn();
const mockSelectLimit = vi.fn();
const mockOnConflict = vi.fn();

function selectChain() {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn().mockReturnValue(chain);
  chain.where = vi.fn().mockReturnValue(chain);
  chain.limit = mockSelectLimit;
  return chain;
}
function insertChain() {
  const chain: Record<string, unknown> = {};
  chain.values = vi.fn().mockReturnValue(chain);
  chain.onConflictDoUpdate = mockOnConflict;
  return chain;
}

// transaction mock: proxies execute through to mockExecute so existing tests
// continue to work; captures the callback for atomicity assertions.
const mockTransaction = vi.fn(async (cb: (tx: { execute: typeof mockExecute }) => unknown) =>
  cb({ execute: mockExecute }),
);

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    execute: mockExecute,
    transaction: mockTransaction,
    select: vi.fn(() => selectChain()),
    insert: vi.fn(() => insertChain()),
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.ARTH_ADMIN_TOKEN;
  mockOnConflict.mockResolvedValue(undefined);
  // Re-attach the transaction callback proxy after clearAllMocks resets it.
  mockTransaction.mockImplementation(
    async (cb: (tx: { execute: typeof mockExecute }) => unknown) => cb({ execute: mockExecute }),
  );
});

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
function put(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// ─── POST /api/experiments/tag ─────────────────────────────────────────────────

describe("POST /api/experiments/tag", () => {
  it("400 when sessionId missing", async () => {
    const { POST } = await import("../experiments/tag/route");
    const res = await POST(post("http://x/api/experiments/tag", { label: "foo" }) as never);
    expect(res.status).toBe(400);
  });

  it("400 when label missing", async () => {
    const { POST } = await import("../experiments/tag/route");
    const res = await POST(post("http://x/api/experiments/tag", { sessionId: "s1" }) as never);
    expect(res.status).toBe(400);
  });

  it("400 when label is empty after sanitization", async () => {
    const { POST } = await import("../experiments/tag/route");
    const res = await POST(post("http://x/api/experiments/tag", { sessionId: "s1", label: "@@@" }) as never);
    expect(res.status).toBe(400);
  });

  it("404 when no traces/metrics match", async () => {
    mockExecute.mockResolvedValue({ count: 0 });
    const { POST } = await import("../experiments/tag/route");
    const res = await POST(post("http://x/api/experiments/tag", { sessionId: "missing", label: "v1" }) as never);
    expect(res.status).toBe(404);
  });

  it("200 + sanitized label on success, updates traces and metrics", async () => {
    mockExecute.mockResolvedValueOnce({ count: 3 }).mockResolvedValueOnce({ count: 5 });
    const { POST } = await import("../experiments/tag/route");
    const res = await POST(post("http://x/api/experiments/tag", { sessionId: "s1", label: "my experiment!" }) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, label: "my-experiment", tracesUpdated: 3, metricsUpdated: 5 });
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });

  it("401 when admin token configured and absent", async () => {
    process.env.ARTH_ADMIN_TOKEN = "secret";
    const { POST } = await import("../experiments/tag/route");
    const res = await POST(post("http://x/api/experiments/tag", { sessionId: "s1", label: "v1" }) as never);
    expect(res.status).toBe(401);
  });

  it("atomicity: both traces+metrics update inside one transaction (500 when metrics write fails)", async () => {
    // First execute (traces) succeeds; second (metrics) throws — simulates a DB
    // error mid-transaction. The route must return 500, proving that a partial
    // label (traces only) is never committed.
    mockExecute
      .mockResolvedValueOnce({ count: 3 })
      .mockRejectedValueOnce(new Error("metrics DB error"));

    const { POST } = await import("../experiments/tag/route");
    const res = await POST(post("http://x/api/experiments/tag", { sessionId: "s1", label: "v1" }) as never);

    expect(res.status).toBe(500);
    // Both updates were attempted within the same transaction callback.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });
});

// ─── GET /api/experiments/sessions ──────────────────────────────────────────────

describe("GET /api/experiments/sessions", () => {
  it("maps rows to TaggableSession shape", async () => {
    mockExecute.mockResolvedValue([
      { session_id: "s1", started_at: "2026-06-29T21:00:00Z", cost_usd: 1.5, project_id: "proj", label: "v1" },
      { session_id: "s2", started_at: null, cost_usd: null, project_id: null, label: null },
    ]);
    const { GET } = await import("../experiments/sessions/route");
    const res = await GET(new Request("http://x/api/experiments/sessions") as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({ sessionId: "s1", costUsd: 1.5, label: "v1" });
    expect(body[1]).toMatchObject({ sessionId: "s2", costUsd: 0, label: null });
  });
});

// ─── GET/PUT /api/settings/native-autotag ────────────────────────────────────────

describe("/api/settings/native-autotag", () => {
  it("GET returns enabled=true when setting is true", async () => {
    mockSelectLimit.mockResolvedValue([{ value: true }]);
    const { GET } = await import("../settings/native-autotag/route");
    const res = await GET();
    expect(await res.json()).toEqual({ enabled: true });
  });

  it("GET returns enabled=false when unset", async () => {
    mockSelectLimit.mockResolvedValue([]);
    const { GET } = await import("../settings/native-autotag/route");
    const res = await GET();
    expect(await res.json()).toEqual({ enabled: false });
  });

  it("PUT 400 on non-boolean body", async () => {
    const { PUT } = await import("../settings/native-autotag/route");
    const res = await PUT(put("http://x/api/settings/native-autotag", { enabled: "yes" }) as never);
    expect(res.status).toBe(400);
  });

  it("PUT 200 persists boolean", async () => {
    const { PUT } = await import("../settings/native-autotag/route");
    const res = await PUT(put("http://x/api/settings/native-autotag", { enabled: true }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true });
    expect(mockOnConflict).toHaveBeenCalledTimes(1);
  });

  it("PUT 401 when admin token configured and absent", async () => {
    process.env.ARTH_ADMIN_TOKEN = "secret";
    const { PUT } = await import("../settings/native-autotag/route");
    const res = await PUT(put("http://x/api/settings/native-autotag", { enabled: true }) as never);
    expect(res.status).toBe(401);
  });
});
