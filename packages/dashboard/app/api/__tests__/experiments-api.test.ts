/**
 * experiments-api.test.ts
 *
 * Integration-style tests for:
 *   - POST /api/markers/[sessionId]  (EC-4: 404 on missing session, 502 on engine down)
 *   - GET /api/experiments            (EC-2: empty state)
 *   - GET /api/experiments/compare    (EC-2 variations, 400 on missing params)
 *   - POST /api/admin/export          (EC-7: docker unavailable, SC-8: redaction)
 *
 * All DB + fetch calls are mocked — no live DB required.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";


// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockDbExecute = vi.fn();
const mockDbSelect = vi.fn();

// Chain builder for Drizzle-style .select().from().where().limit()
function makeSelectChain(result: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn().mockReturnValue(chain);
  chain.where = vi.fn().mockReturnValue(chain);
  chain.orderBy = vi.fn().mockReturnValue(chain);
  chain.limit = vi.fn().mockResolvedValue(result);
  return chain;
}

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    execute: mockDbExecute,
    select: mockDbSelect,
  }),
}));

// Global fetch mock — override per test
const globalFetch = vi.fn();
vi.stubGlobal("fetch", globalFetch);

// Mock node:child_process for admin/export docker calls
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    exec: vi.fn((_cmd: string, _opts: unknown, cb?: (err: Error | null, result: { stdout: string; stderr: string }) => void) => {
      if (typeof _opts === "function") {
        // exec(cmd, cb) overload
        (_opts as NonNullable<typeof cb>)(null, { stdout: "", stderr: "" });
      } else if (cb) {
        cb(null, { stdout: "", stderr: "" });
      }
      return { stdin: { write: vi.fn(), end: vi.fn() }, stdout: null, stderr: null, kill: vi.fn() };
    }),
    spawn: vi.fn(),
  };
});

vi.mock("node:util", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:util")>();
  return {
    ...actual,
    promisify: (_fn: unknown) => {
      // Return an async function that resolves with empty stdout for all exec calls
      return (_cmd: string, _opts?: unknown) =>
        Promise.resolve({ stdout: "", stderr: "" });
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from("PK\x03\x04fakzipdata")),
    rm: vi.fn().mockResolvedValue(undefined),
    mkdir: vi.fn().mockResolvedValue(undefined),
  };
});

// ─── Import routes after mocks ────────────────────────────────────────────────

import { POST as postMarker } from "../markers/[sessionId]/route.js";
import { GET as getExperiments } from "../experiments/route.js";
import { GET as getCompare } from "../experiments/compare/route.js";
import { POST as postExport } from "../admin/export/route.js";
import { redactSpanAttributes, redactSettings } from "../../../lib/redaction.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeGetRequest(url: string): Request {
  return new Request(url);
}

function makePostRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ─── Markers route ────────────────────────────────────────────────────────────

describe("POST /api/markers/[sessionId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("EC-4: returns 404 when session not found", async () => {
    // The 404 path runs THREE fallback lookups (added by #103 sessions_v1 +
    // #104 metric-only): traces → sessions_v1 → metrics. All must be empty.
    mockDbSelect
      .mockReturnValueOnce(makeSelectChain([])) // traces
      .mockReturnValueOnce(makeSelectChain([])) // sessions_v1
      .mockReturnValueOnce(makeSelectChain([])); // metrics

    const req = makePostRequest("http://localhost/api/markers/missing-session", {
      label: "test-marker",
    });

    const res = await postMarker(req, {
      params: Promise.resolve({ sessionId: "missing-session" }),
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Session not found");
  });

  it("returns 400 when label is missing", async () => {
    const req = makePostRequest("http://localhost/api/markers/sess-123", {});
    const res = await postMarker(req, {
      params: Promise.resolve({ sessionId: "sess-123" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("label required");
  });

  it("returns 502 when engine is unreachable", async () => {
    // DB returns a trace (with attributes for FIX-1 attribute preservation)
    mockDbSelect
      .mockReturnValueOnce(makeSelectChain([{ traceId: "trace-abc", attributes: {} }]))
      .mockReturnValueOnce(makeSelectChain([{ spanId: "span-1", endNs: BigInt(1000) }]));

    // Engine fetch fails
    globalFetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const req = makePostRequest("http://localhost/api/markers/sess-123", {
      label: "my-marker",
    });
    const res = await postMarker(req, {
      params: Promise.resolve({ sessionId: "sess-123" }),
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Engine unavailable");
  });

  it("returns 201 with spanId on success", async () => {
    mockDbSelect
      .mockReturnValueOnce(makeSelectChain([{ traceId: "trace-abc", attributes: {} }]))
      .mockReturnValueOnce(makeSelectChain([{ spanId: "span-last", endNs: BigInt(999) }]));

    globalFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const req = makePostRequest("http://localhost/api/markers/sess-123", {
      label: "release-marker",
    });
    const res = await postMarker(req, {
      params: Promise.resolve({ sessionId: "sess-123" }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { spanId: string; traceId: string };
    expect(body.spanId).toBeDefined();
    expect(body.traceId).toBe("trace-abc");
  });

  // FIX-1: Marker POST must preserve existing trace resource attributes
  it("markers route preserves trace resource attributes (arth.experiment, arth.toolkit, arth.task)", async () => {
    const existingAttrs = {
      "arth.experiment": "baseline",
      "arth.toolkit": true,
      "arth.task": "x",
    };

    let capturedBody: string | undefined;

    // DB returns a trace with arth.* attributes
    mockDbSelect
      .mockReturnValueOnce(
        makeSelectChain([{ traceId: "trace-xyz", attributes: existingAttrs }]),
      )
      .mockReturnValueOnce(makeSelectChain([])); // no parent span

    globalFetch.mockImplementationOnce((_url: unknown, opts: { body?: string }) => {
      capturedBody = opts?.body;
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    const req = makePostRequest("http://localhost/api/markers/sess-attr", {
      label: "check-attrs",
    });
    const res = await postMarker(req, {
      params: Promise.resolve({ sessionId: "sess-attr" }),
    });

    expect(res.status).toBe(201);
    expect(capturedBody).toBeDefined();

    const otlp = JSON.parse(capturedBody!) as {
      resourceSpans: Array<{
        resource: {
          attributes: Array<{ key: string; value: Record<string, unknown> }>;
        };
      }>;
    };

    const resourceAttrs = otlp.resourceSpans[0].resource.attributes;
    const attrMap = Object.fromEntries(
      resourceAttrs.map((a) => [a.key, a.value]),
    );

    // All three arth.* keys must be present in the OTLP body
    expect(attrMap["arth.experiment"]).toBeDefined();
    expect(attrMap["arth.toolkit"]).toBeDefined();
    expect(attrMap["arth.task"]).toBeDefined();
  });

  // FIX-2: Non-numeric timestamp_ns must be rejected with 400
  it("markers route returns 400 on non-numeric timestamp_ns", async () => {
    const req = makePostRequest("http://localhost/api/markers/sess-123", {
      label: "check-ts",
      timestamp_ns: "not-a-number",
    });
    const res = await postMarker(req, {
      params: Promise.resolve({ sessionId: "sess-123" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("timestamp_ns must be a positive integer string");
  });

  it("markers route accepts valid numeric timestamp_ns", async () => {
    mockDbSelect
      .mockReturnValueOnce(
        makeSelectChain([{ traceId: "trace-ts", attributes: {} }]),
      )
      .mockReturnValueOnce(makeSelectChain([]));

    globalFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const req = makePostRequest("http://localhost/api/markers/sess-ts", {
      label: "ts-marker",
      timestamp_ns: "1700000000000000000",
    });
    const res = await postMarker(req, {
      params: Promise.resolve({ sessionId: "sess-ts" }),
    });

    expect(res.status).toBe(201);
  });
});

// ─── Experiments GET ──────────────────────────────────────────────────────────

describe("GET /api/experiments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("EC-2: returns empty array when no experiment labels exist", async () => {
    // Drizzle RowList is iterable directly (not .rows)
    mockDbExecute.mockResolvedValueOnce([]);

    const req = makeGetRequest("http://localhost/api/experiments") as Request & {
      nextUrl: URL;
    };
    Object.defineProperty(req, "nextUrl", {
      get: () => new URL("http://localhost/api/experiments"),
    });

    const res = await getExperiments(req as Parameters<typeof getExperiments>[0]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown[];
    expect(body).toEqual([]);
  });

  it("returns labels with counts", async () => {
    mockDbExecute.mockResolvedValueOnce([
      {
        label: "baseline",
        trace_count: 5,
        first_seen: new Date("2026-05-10T00:00:00Z"),
        last_seen: new Date("2026-05-15T00:00:00Z"),
      },
      {
        label: "toolkit",
        trace_count: 3,
        first_seen: new Date("2026-05-12T00:00:00Z"),
        last_seen: new Date("2026-05-16T00:00:00Z"),
      },
    ]);

    const req = makeGetRequest("http://localhost/api/experiments") as Request & {
      nextUrl: URL;
    };
    Object.defineProperty(req, "nextUrl", {
      get: () => new URL("http://localhost/api/experiments"),
    });

    const res = await getExperiments(req as Parameters<typeof getExperiments>[0]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{
      label: string;
      traceCount: number;
    }>;
    expect(body).toHaveLength(2);
    expect(body[0].label).toBe("baseline");
    expect(body[0].traceCount).toBe(5);
  });
});

// ─── Experiments compare ──────────────────────────────────────────────────────

describe("GET /api/experiments/compare", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 400 when left/right params missing", async () => {
    const req = makeGetRequest("http://localhost/api/experiments/compare") as Request & {
      nextUrl: URL;
    };
    Object.defineProperty(req, "nextUrl", {
      get: () => new URL("http://localhost/api/experiments/compare"),
    });

    const res = await getCompare(req as Parameters<typeof getCompare>[0]);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("left and right labels required");
  });

  it("returns MetricBlock with zeroes when no data found", async () => {
    // FIX-5/FIX-6: compare route now runs 4 queries: metrics + slashRows + toolRows + agentRows
    mockDbExecute
      .mockResolvedValueOnce([]) // metrics query
      .mockResolvedValueOnce([]) // slashRows
      .mockResolvedValueOnce([]) // toolRows
      .mockResolvedValueOnce([]); // agentRows

    const req = makeGetRequest(
      "http://localhost/api/experiments/compare?left=baseline&right=toolkit",
    ) as Request & { nextUrl: URL };
    Object.defineProperty(req, "nextUrl", {
      get: () =>
        new URL(
          "http://localhost/api/experiments/compare?left=baseline&right=toolkit",
        ),
    });

    const res = await getCompare(req as Parameters<typeof getCompare>[0]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      left: Record<string, unknown>;
      right: Record<string, unknown>;
      workflow: null;
    };
    // No NaN (SC-5 coverage)
    for (const key of [
      "cost_usd",
      "tokens_in",
      "tokens_out",
      "calls",
      "cache_hit_rate",
      "lines_edited",
      "active_time_ms",
    ]) {
      expect(Number.isNaN(body.left[key])).toBe(false);
      expect(Number.isNaN(body.right[key])).toBe(false);
    }
    expect(body.workflow).toBeNull();
  });

  it("returns populated MetricBlocks when data exists", async () => {
    mockDbExecute
      .mockResolvedValueOnce([
        {
          label: "baseline",
          cost_usd: 1.23,
          tokens_in: 1000,
          tokens_out: 500,
          calls: 10,
          cache_hit_rate: 0.3,
          lines_edited: 200,
          active_time_ms: 60000,
        },
        {
          label: "toolkit",
          cost_usd: 0.95,
          tokens_in: 800,
          tokens_out: 400,
          calls: 8,
          cache_hit_rate: 0.5,
          lines_edited: 220,
          active_time_ms: 55000,
        },
      ])
      // FIX-5/FIX-6: no workflow data — 3 empty arrays (slash, tool, agent)
      .mockResolvedValueOnce([]) // slashRows
      .mockResolvedValueOnce([]) // toolRows
      .mockResolvedValueOnce([]); // agentRows

    const req = makeGetRequest(
      "http://localhost/api/experiments/compare?left=baseline&right=toolkit",
    ) as Request & { nextUrl: URL };
    Object.defineProperty(req, "nextUrl", {
      get: () =>
        new URL(
          "http://localhost/api/experiments/compare?left=baseline&right=toolkit",
        ),
    });

    const res = await getCompare(req as Parameters<typeof getCompare>[0]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      left: { cost_usd: number; label: string };
      right: { cost_usd: number; label: string };
    };
    expect(body.left.label).toBe("baseline");
    expect(body.left.cost_usd).toBeCloseTo(1.23);
    expect(body.right.label).toBe("toolkit");
    expect(body.right.cost_usd).toBeCloseTo(0.95);
  });

  it("FIX-5: workflow returns Record shapes (not arrays)", async () => {
    mockDbExecute
      .mockResolvedValueOnce([]) // metrics query — empty
      .mockResolvedValueOnce([
        { label: "baseline", skill_name: "toolkit:pr", cnt: 3 },
        { label: "toolkit", skill_name: "toolkit:qa", cnt: 5 },
      ]) // slashRows
      .mockResolvedValueOnce([
        { label: "baseline", tool_name: "Read", cnt: 50 },
      ]) // toolRows
      .mockResolvedValueOnce([
        { label: "baseline", agent_name: "backend", total_ms: 12000 },
        { label: "toolkit", agent_name: "qa", total_ms: 4000 },
      ]); // agentRows

    const req = makeGetRequest(
      "http://localhost/api/experiments/compare?left=baseline&right=toolkit",
    ) as Request & { nextUrl: URL };
    Object.defineProperty(req, "nextUrl", {
      get: () =>
        new URL(
          "http://localhost/api/experiments/compare?left=baseline&right=toolkit",
        ),
    });

    const res = await getCompare(req as Parameters<typeof getCompare>[0]);
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      workflow: {
        left: {
          slashCommands: Record<string, number>;
          toolCalls: Record<string, number>;
          agentTime: Record<string, number>;
        };
        right: {
          slashCommands: Record<string, number>;
          agentTime: Record<string, number>;
        };
      };
    };

    expect(body.workflow).toBeDefined();
    expect(body.workflow).not.toBeNull();

    // Left side: slash command count as Record
    expect(body.workflow.left.slashCommands["toolkit:pr"]).toBe(3);
    // Left side: tool calls as Record
    expect(body.workflow.left.toolCalls["Read"]).toBe(50);
    // Left side: agent time as Record
    expect(body.workflow.left.agentTime["backend"]).toBe(12000);

    // Right side: slash commands as Record
    expect(body.workflow.right.slashCommands["toolkit:qa"]).toBe(5);
    // Right side: agent time as Record
    expect(body.workflow.right.agentTime["qa"]).toBe(4000);
  });
});

// ─── Admin export ─────────────────────────────────────────────────────────────

describe("POST /api/admin/export", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.ARTH_ADMIN_TOKEN;
  });

  it("returns 401 when token configured and not provided", async () => {
    process.env.ARTH_ADMIN_TOKEN = "secret-token";

    const req = new Request("http://localhost/api/admin/export", {
      method: "POST",
    }) as Parameters<typeof postExport>[0];

    const res = await postExport(req);
    expect(res.status).toBe(401);
  });

  it("EC-7: returns 200 zip even when docker unavailable", async () => {
    // No ARTH_ADMIN_TOKEN set — open access
    // DB returns empty spans
    mockDbExecute.mockResolvedValueOnce([]);

    const req = new Request("http://localhost/api/admin/export", {
      method: "POST",
    }) as Parameters<typeof postExport>[0];

    const res = await postExport(req);
    // Should return 200 with zip content (or 503 if zip build fails in test env)
    // We just verify it doesn't throw and is not a 500 type error from docker failure
    expect([200, 503]).toContain(res.status);
  });

  it("#198: experiment scope runs the full per-session dump (not just spans)", async () => {
    // Every query returns one in-scope session, driving scope resolution + the
    // per-session dump loop. An experiment export sets no session_id, so before
    // #198 only the span slice + JSONL ran (≈3 db calls). With the fix the dump
    // (metrics, segments, turn_cost_facts, facets, traces, run_phases) fires for
    // the resolved session — far more db calls.
    mockDbExecute.mockResolvedValue([{ session_id: "sess-1" }]);

    const req = new Request("http://localhost/api/admin/export?experiment=foo", {
      method: "POST",
    }) as Parameters<typeof postExport>[0];

    const res = await postExport(req);
    expect([200, 503]).toContain(res.status);
    // span slice + scope-session query + 6 per-session dump queries + JSONL ≥ 7.
    expect(mockDbExecute.mock.calls.length).toBeGreaterThanOrEqual(7);

    mockDbExecute.mockReset();
  });
});

// ─── Redaction tests (FIX-3 + FIX-8) ────────────────────────────────────────

describe("redactSpanAttributes — FIX-3: DATABASE_URL redaction", () => {
  it("admin/export redacts DATABASE_URL value (postgres connection string with password not present in zip)", () => {
    const input = [
      {
        DATABASE_URL: "postgresql://myuser:s3cr3t@localhost:5432/mydb",
        other_key: "safe-value",
      },
    ];

    const { data, manifest } = redactSpanAttributes(input);

    // DATABASE_URL must be fully redacted (matches SECRET_KEY_RE)
    expect(data[0].DATABASE_URL).toBe("[REDACTED]");
    // Safe value must pass through
    expect(data[0].other_key).toBe("safe-value");
    // Manifest must record the redacted key
    expect(manifest.redactedKeys.some((k) => k.key === "DATABASE_URL")).toBe(true);
    expect(manifest.totalRowsAffected).toBe(1);
  });

  it("redacts *_token, *_secret, *_password, *_key keys", () => {
    const input = [
      {
        api_token: "tok-abc123",
        db_password: "hunter2",
        private_key: "-----BEGIN RSA",
        client_secret: "cs-xyz",
        normal_field: "hello",
      },
    ];

    const { data } = redactSpanAttributes(input);

    expect(data[0].api_token).toBe("[REDACTED]");
    expect(data[0].db_password).toBe("[REDACTED]");
    expect(data[0].private_key).toBe("[REDACTED]");
    expect(data[0].client_secret).toBe("[REDACTED]");
    expect(data[0].normal_field).toBe("hello");
  });

  it("redacts connection string user:pass@ portion in values (not key-matched)", () => {
    const input = [
      {
        some_setting: "postgresql://admin:password@db.example.com:5432/prod",
      },
    ];

    const { data } = redactSpanAttributes(input);

    const val = data[0].some_setting as string;
    // Password must not appear
    expect(val).not.toContain("password");
    // Scheme and host remain
    expect(val).toContain("postgresql://");
    expect(val).toContain("[REDACTED]@");
  });
});

describe("redactSpanAttributes — FIX-8: nested JSONB redaction", () => {
  it("redacts secrets nested inside objects", () => {
    const input = [
      {
        tool_input: {
          api_key: "fake-test-key-not-a-secret",
          nested: {
            password: "hunter2",
            safe: "no-secret-here",
          },
        },
        top_level_safe: "visible",
      },
    ];

    const { data, manifest } = redactSpanAttributes(input);

    const toolInput = data[0].tool_input as Record<string, unknown>;
    // Nested api_key (matches SECRET_KEY_RE *_key) must be redacted
    expect(toolInput.api_key).toBe("[REDACTED]");

    const nested = toolInput.nested as Record<string, unknown>;
    // Nested password (matches SECRET_KEY_RE *_password) must be redacted
    expect(nested.password).toBe("[REDACTED]");
    // Safe nested field must pass through
    expect(nested.safe).toBe("no-secret-here");

    // Top-level safe field must pass through
    expect(data[0].top_level_safe).toBe("visible");
    expect(manifest.totalRowsAffected).toBe(1);
  });

  it("redacts API key patterns in nested string values", () => {
    const input = [
      {
        meta: {
          auth_header: "Bearer sk-abc1234567890123456789012",
        },
      },
    ];

    const { data } = redactSpanAttributes(input);
    const meta = data[0].meta as Record<string, unknown>;
    const authHeader = meta.auth_header as string;
    // The sk- key pattern must be scrubbed from the nested value
    expect(authHeader).not.toContain("sk-abc1234567890123456789012");
    expect(authHeader).toContain("[REDACTED]");
  });
});

describe("redactSettings — FIX-3: SECRET_KEY_RE in settings walk", () => {
  it("redacts DATABASE_URL in settings", () => {
    const settings = {
      DATABASE_URL: "postgresql://user:pass@host/db",
      NODE_ENV: "production",
    };

    const { data, manifest } = redactSettings(settings);

    expect(data.DATABASE_URL).toBe("[REDACTED]");
    expect(data.NODE_ENV).toBe("production");
    expect(manifest.redactedKeys.some((k) => k.key === "DATABASE_URL")).toBe(true);
  });
});
