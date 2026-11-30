/**
 * Integration smoke test for the OTLP HTTP receiver.
 *
 * Spins up the Hono app in-process (no bound port needed for unit testing),
 * POSTs a synthetic OTLP payload, and verifies rows appear in the real DB.
 * Uses the same postgres://arth:arth@localhost:5433/arth_engine test DB.
 * Cleans up created rows after each test.
 */

import { readFileSync } from "node:fs";
import net, { type AddressInfo, type Socket } from "node:net";
import { flushPendingCostClassifications } from "../ingestion/persist.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Hono } from "hono";
import { app } from "../server.js";
import { checkReadiness, registerHealthRoutes } from "../server/admin-routes.js";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { getTestDbUrl } from "./test-db-url.js";

const TEST_URL = getTestDbUrl();

let client: postgres.Sql;
let db: EngineDb;

// Unique trace IDs to avoid collisions between test runs
const RUN_ID = Date.now();
const OBSERVED_TRACE_ID = `test-codex-observed-${RUN_ID}`;
const OBSERVED_SESSION_ID = `test-codex-session-${RUN_ID}`;
const TEST_TRACE_ID = `test-otlp-integ-${RUN_ID}`;
const TEST_SESSION_ID = `integ-session-${RUN_ID}`;
const TEST_SPAN_ID_1 = `test-span-1-${RUN_ID}`;
const TEST_SPAN_ID_2 = `test-span-2-${RUN_ID}`;
const JSONL_TRACE_ID = `test-jsonl-integ-${RUN_ID}`;
const JSONL_SESSION_ID = `integ-jsonl-session-${RUN_ID}`;

beforeAll(() => {
  client = postgres(TEST_URL);
  db = drizzle(client, { schema });
});

afterAll(async () => {
  await flushPendingCostClassifications();
  await client`DELETE FROM turn_cost_facts WHERE trace_id = ${OBSERVED_TRACE_ID}`;
  await client`DELETE FROM spans WHERE trace_id = ${OBSERVED_TRACE_ID}`;
  await client`DELETE FROM traces WHERE trace_id = ${OBSERVED_TRACE_ID}`;
  await client`DELETE FROM session_segments WHERE session_id = ${OBSERVED_SESSION_ID}`;
  // Clean up test rows — spans first (FK child), then traces
  await client`DELETE FROM spans WHERE trace_id = ${TEST_TRACE_ID}`;
  await client`DELETE FROM traces WHERE trace_id = ${TEST_TRACE_ID}`;
  await client`DELETE FROM spans WHERE trace_id = ${JSONL_TRACE_ID}`;
  await client`DELETE FROM traces WHERE trace_id = ${JSONL_TRACE_ID}`;
  await client.end();
});

function makeOtlpPayload(traceId: string, spanIds: string[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "claude-agents-test" } },
            { key: "session.id", value: { stringValue: TEST_SESSION_ID } },
            { key: "project.cwd", value: { stringValue: "/test/project" } },
          ],
        },
        scopeSpans: [
          {
            spans: spanIds.map((spanId, i) => ({
              traceId,
              spanId,
              parentSpanId: i > 0 ? spanIds[0] : undefined,
              name: i === 0 ? "session.start" : `tool.use.${i}`,
              startTimeUnixNano: String(1_700_000_000_000_000_000 + i * 1_000_000_000),
              endTimeUnixNano: String(1_700_000_000_500_000_000 + i * 1_000_000_000),
              attributes: [
                { key: "event.type", value: { stringValue: i === 0 ? "SessionStart" : "tool_use" } },
                { key: "tool.name", value: { stringValue: "Read" } },
              ],
              status: { code: 1 }, // OK
            })),
          },
        ],
      },
    ],
  };
}

describe("POST /v1/traces", () => {
  it("returns 202 with partialSuccess body", async () => {
    const payload = makeOtlpPayload(TEST_TRACE_ID, [TEST_SPAN_ID_1, TEST_SPAN_ID_2]);

    const response = await app.request("/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toEqual({ partialSuccess: {} });
  });

  it("persists a trace row in the DB", async () => {
    const [trace] = await db
      .select()
      .from(schema.traces)
      .where(eq(schema.traces.traceId, TEST_TRACE_ID));

    expect(trace).toBeDefined();
    expect(trace.traceId).toBe(TEST_TRACE_ID);
    expect(trace.tool).toBe("claude-agents-test");
    expect(trace.sessionId).toBe(TEST_SESSION_ID);
    // post-PR #115: OTLP normalizer derives `basename(project.cwd)` so the
    // canonical project_id matches projects.id (basename) — full path is
    // stored on projects.path.
    expect(trace.projectId).toBe("project");
    expect(trace.spanCount).toBeGreaterThanOrEqual(2);
  });

  it("persists span rows in the DB", async () => {
    const spanRows = await db
      .select()
      .from(schema.spans)
      .where(eq(schema.spans.traceId, TEST_TRACE_ID));

    expect(spanRows.length).toBe(2);
    const names = spanRows.map((s) => s.name).sort();
    expect(names).toContain("session.start");
    expect(names).toContain("tool.use.1");
  });

  it("is idempotent — re-posting does not create duplicate spans", async () => {
    const payload = makeOtlpPayload(TEST_TRACE_ID, [TEST_SPAN_ID_1, TEST_SPAN_ID_2]);

    // Post the same payload again
    const response = await app.request("/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(response.status).toBe(202);

    const spanRows = await db
      .select()
      .from(schema.spans)
      .where(eq(schema.spans.traceId, TEST_TRACE_ID));

    // Should still have exactly 2 spans
    expect(spanRows.length).toBe(2);
  });

  it("returns 400 for missing resourceSpans", async () => {
    const response = await app.request("/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wrongKey: [] }),
    });
    expect(response.status).toBe(400);
  });

  it("returns 400 for invalid JSON", async () => {
    const response = await app.request("/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not-json",
    });
    expect(response.status).toBe(400);
  });

  // Issue #226 — bodies over the 10 MB cap must be rejected with 413 instead
  // of being buffered unbounded (OOM vector).
  it("returns 413 for an oversized JSON body (11 MB)", async () => {
    const response = await app.request("/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"resourceSpans":["${"x".repeat(11 * 1024 * 1024)}"]}`,
    });
    expect(response.status).toBe(413);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("Payload too large");
  });
});

describe("POST /api/ingest/jsonl", () => {
  function makeJsonlBody(): string {
    const root = {
      trace_id: JSONL_TRACE_ID,
      span_id: `jsonl-root-${RUN_ID}`,
      session_id: JSONL_SESSION_ID,
      project_dir: "/test/project",
    };
    const spans = [1, 2].map((i) => ({
      name: `hook.span.${i}`,
      trace_id: JSONL_TRACE_ID,
      span_id: `jsonl-span-${i}-${RUN_ID}`,
      start_ns: 1_700_000_000_000_000_000 + i * 1_000_000_000,
      end_ns: 1_700_000_000_500_000_000 + i * 1_000_000_000,
      attrs: { "event.type": "hook" },
    }));
    return [root, ...spans].map((l) => JSON.stringify(l)).join("\n");
  }

  it("ingests a normal NDJSON body (202) and persists spans", async () => {
    const response = await app.request("/api/ingest/jsonl", {
      method: "POST",
      headers: { "Content-Type": "application/x-ndjson" },
      body: makeJsonlBody(),
    });

    expect(response.status).toBe(202);
    const body = await response.json() as { traceId: string; spansIngested: number };
    expect(body.traceId).toBe(JSONL_TRACE_ID);
    expect(body.spansIngested).toBe(2);

    const spanRows = await db
      .select()
      .from(schema.spans)
      .where(eq(schema.spans.traceId, JSONL_TRACE_ID));
    expect(spanRows.length).toBe(2);
  });

  // Issue #228 — same OOM class as #226: `c.req.text()` must not buffer an
  // oversized POST unbounded. Bodies over the 50 MB cap get 413.
  it("returns 413 for an oversized body (51 MB)", async () => {
    const response = await app.request("/api/ingest/jsonl", {
      method: "POST",
      headers: { "Content-Type": "application/x-ndjson" },
      body: `{"pad":"${"x".repeat(51 * 1024 * 1024)}"}`,
    });
    expect(response.status).toBe(413);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("Payload too large");
  });
});

describe("GET /api/health", () => {
  it("returns ok:true", async () => {
    const response = await app.request("/api/health");
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  // Readiness: the health route must fail when the DB is down or the schema was
  // never pushed (the container entrypoint continues after a failed migration).
  const healthApp = (target: EngineDb): Hono => {
    const a = new Hono();
    registerHealthRoutes(a, () => target);
    return a;
  };
  const withDb = async (url: string, fn: (d: EngineDb) => Promise<void>): Promise<void> => {
    const c = postgres(url, { connect_timeout: 1, max: 1, onnotice: () => {} });
    try {
      await fn(drizzle(c, { schema }));
    } finally {
      await c.end({ timeout: 1 });
    }
  };

  it("DB ok + schema applied → 200 {ok:true} (body unchanged)", async () => {
    const res = await healthApp(db).request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await checkReadiness(db)).toEqual({ ok: true });
  });

  it("DB unreachable → 503 database_unreachable, within the timeout", async () => {
    // Port 1 on loopback: nothing listens, connect is refused immediately.
    await withDb("postgres://arth:arth@127.0.0.1:1/arth_test", async (down) => {
      const started = Date.now();
      const res = await healthApp(down).request("/api/health");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, reason: "database_unreachable" });
      expect(Date.now() - started).toBeLessThan(5000);
    });
  });

  it("DB hangs → 503 database_unreachable after the readiness timeout", async () => {
    const sockets: Socket[] = [];
    // Accepts TCP but never speaks the Postgres protocol: a hung DB.
    const server = net.createServer((s) => { sockets.push(s); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      await withDb(`postgres://arth:arth@127.0.0.1:${port}/arth_test`, async (hung) => {
        const started = Date.now();
        const r = await checkReadiness(hung, 300);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toBe("database_unreachable");
        expect(Date.now() - started).toBeLessThan(2000);
      });
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("DB reachable but schema not migrated → 503 schema_not_migrated", async () => {
    // The server's built-in `postgres` database exists but has none of our tables.
    const bare = new URL(TEST_URL);
    bare.pathname = "/postgres";
    await withDb(bare.toString(), async (empty) => {
      const res = await healthApp(empty).request("/api/health");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, reason: "schema_not_migrated" });
      const r = await checkReadiness(empty);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.detail).toMatch(/expected column\(s\) missing/);
    });
  });

  it("/health stays liveness-only (no DB): 200 even when the DB is down", async () => {
    await withDb("postgres://arth:arth@127.0.0.1:1/arth_test", async (down) => {
      const res = await healthApp(down).request("/health");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    });
  });
});

describe("GET /api/traces", () => {
  it("returns an array", async () => {
    const response = await app.request("/api/traces");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Array.isArray(body)).toBe(true);
  });

  it("filters by project query param", async () => {
    // post-PR #115: project_id is the basename, so the filter value must be too.
    const response = await app.request(`/api/traces?project=${encodeURIComponent("project")}`);
    expect(response.status).toBe(200);
    const body = await response.json() as Array<{ projectId: string }>;
    expect(Array.isArray(body)).toBe(true);
    for (const row of body) {
      expect(row.projectId).toBe("project");
    }
  });
});

describe("GET /api/traces/:traceId", () => {
  it("returns the trace row", async () => {
    const response = await app.request(`/api/traces/${TEST_TRACE_ID}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { traceId: string };
    expect(body.traceId).toBe(TEST_TRACE_ID);
  });

  it("returns 404 for unknown traceId", async () => {
    const response = await app.request("/api/traces/nonexistent-trace-xxx");
    expect(response.status).toBe(404);
  });
});

describe("GET /api/traces/:traceId/spans", () => {
  it("returns spans ordered by startNs", async () => {
    const response = await app.request(`/api/traces/${TEST_TRACE_ID}/spans`);
    expect(response.status).toBe(200);
    const body = await response.json() as Array<{ traceId: string }>;
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(2);
    for (const span of body) {
      expect(span.traceId).toBe(TEST_TRACE_ID);
    }
  });
});


describe("actual Codex operations.py observed hook payloads", () => {
  it("persists receipts without inventing success, failure, cost facts or analytical segments", async () => {
    // Captured from toolkit hooks/codex/operations.py at ae6423f with request stubbed.
    const payloads = JSON.parse(readFileSync(new URL("../ingestion/__fixtures__/codex-observed-hooks.json", import.meta.url), "utf8"));
    let count = 0;
    for (const payload of payloads) {
      const resource = payload.resourceSpans[0];
      resource.resource.attributes.find((a: { key: string }) => a.key === "session.id").value.stringValue = OBSERVED_SESSION_ID;
      const span = resource.scopeSpans[0].spans[0];
      span.traceId = OBSERVED_TRACE_ID;
      span.spanId = `observed-${RUN_ID}-${count++}`;
      // Test inherited policy: resource observe_only still applies without span flag.
      span.attributes = span.attributes.filter((a: { key: string }) => a.key !== "arth.observe_only");
      const response = await app.request("/v1/traces", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      expect(response.status).toBe(202);
    }
    await flushPendingCostClassifications();
    const [trace] = await client`SELECT * FROM traces WHERE trace_id = ${OBSERVED_TRACE_ID}`;
    expect(trace.span_count).toBe(7);
    expect(trace.session_id).toBe(OBSERVED_SESSION_ID);
    expect(trace.tool).toBe("codex-cli");
    expect(trace.project_id).toBe("acme-corp/codex-hook-fixture");
    expect(trace.attributes["arth.group_id"]).toBe("arth-hook-test-group");
    expect(trace.outcome).toBeNull();
    expect(trace.outcome_source).toBeNull();
    expect(trace.cost_usd).toBeNull();
    const rows = await client`SELECT * FROM spans WHERE trace_id = ${OBSERVED_TRACE_ID}`;
    expect(rows).toHaveLength(7);
    expect(rows.every((row) => row.agent_name === null && row.skill_name === null)).toBe(true);
    expect(rows.find((row) => row.event_type === "PhaseMarker")?.attributes["phase.name"]).toBe("verify");
    expect(await client`SELECT * FROM turn_cost_facts WHERE trace_id = ${OBSERVED_TRACE_ID}`).toHaveLength(0);
    expect(await client`SELECT * FROM session_segments WHERE session_id = ${OBSERVED_SESSION_ID}`).toHaveLength(0);
    // An unrelated subsequent batch must not label an old observation-only trace abandoned.
    await client`UPDATE traces SET last_span_at = NOW() - INTERVAL '2 hours' WHERE trace_id = ${OBSERVED_TRACE_ID}`;
    await app.request("/v1/traces", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeOtlpPayload(TEST_TRACE_ID, [`sweep-${RUN_ID}`])),
    });
    const [aged] = await client`SELECT outcome FROM traces WHERE trace_id = ${OBSERVED_TRACE_ID}`;
    expect(aged.outcome).toBeNull();
  });
});
