/**
 * Integration tests for OTLP HTTP **protobuf** ingestion.
 *
 * Mirrors otlp-integration.test.ts, but POSTs binary
 * ExportTraceServiceRequest / ExportMetricsServiceRequest bodies with
 * Content-Type: application/x-protobuf — the encoding the Python OTel SDK
 * uses (arth-memory; Python has no OTLP/JSON exporter). Asserts rows land in
 * the DB exactly like their JSON equivalents, and that JSON requests are
 * unaffected.
 *
 * Uses the same live test DB contract as the other integration suites
 * (DATABASE_URL required; see test-db-url.ts).
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { app } from "../server.js";
import { traceRequestType, metricsRequestType } from "../ingestion/otlp-protobuf.js";
import { getTestDbUrl } from "./test-db-url.js";

const TEST_URL = getTestDbUrl();
const RUN_ID = Date.now();

// Protobuf trace/span ids are 16/8 raw bytes; the engine stores their hex form.
const TRACE_ID_BYTES = randomBytes(16);
const TRACE_ID_HEX = TRACE_ID_BYTES.toString("hex");
const SPAN_ID_BYTES = [randomBytes(8), randomBytes(8)];
const SPAN_ID_HEX = SPAN_ID_BYTES.map((b) => b.toString("hex"));
const TEST_SESSION_ID = `pb-integ-session-${RUN_ID}`;

let client: postgres.Sql;
let db: EngineDb;

beforeAll(() => {
  client = postgres(TEST_URL);
  db = drizzle(client, { schema });
});

afterAll(async () => {
  await client`DELETE FROM metrics WHERE trace_id_attr = ${TRACE_ID_HEX}`;
  await client`DELETE FROM spans WHERE trace_id = ${TRACE_ID_HEX}`;
  await client`DELETE FROM traces WHERE trace_id = ${TRACE_ID_HEX}`;
  await client.end();
});

// ─── Encoders (same message types the decoder uses) ───────────────────────────

function encodeTracePayload(): Uint8Array {
  const obj = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-memory-test" } },
            { key: "session.id", value: { stringValue: TEST_SESSION_ID } },
            { key: "project.cwd", value: { stringValue: "/test/pbproject" } },
          ],
        },
        scopeSpans: [
          {
            spans: SPAN_ID_BYTES.map((spanId, i) => ({
              traceId: TRACE_ID_BYTES,
              spanId,
              ...(i > 0 ? { parentSpanId: SPAN_ID_BYTES[0] } : {}),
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
  return traceRequestType.encode(traceRequestType.fromObject(obj)).finish();
}

function encodeMetricsPayload(): Uint8Array {
  const obj = {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "arth-memory-test" } },
          ],
        },
        scopeMetrics: [
          {
            metrics: [
              {
                name: "claude_code.cost.usage",
                unit: "USD",
                sum: {
                  dataPoints: [
                    {
                      attributes: [
                        { key: "trace.id", value: { stringValue: TRACE_ID_HEX } },
                        { key: "gen_ai.request.model", value: { stringValue: "claude-sonnet-4-5" } },
                      ],
                      timeUnixNano: "1700000001000000000",
                      startTimeUnixNano: "1700000000000000000",
                      asDouble: 0.0456,
                    },
                  ],
                  aggregationTemporality: 1,
                  isMonotonic: true,
                },
              },
            ],
          },
        ],
      },
    ],
  };
  return metricsRequestType.encode(metricsRequestType.fromObject(obj)).finish();
}

async function postProtobuf(path: string, body: Uint8Array): Promise<Response> {
  return await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/x-protobuf" },
    body,
  });
}

// ─── /v1/traces ───────────────────────────────────────────────────────────────

describe("POST /v1/traces (application/x-protobuf)", () => {
  it("returns 202 with partialSuccess body", async () => {
    const response = await postProtobuf("/v1/traces", encodeTracePayload());
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toEqual({ partialSuccess: {} });
  });

  it("persists the trace row with hex trace id + resource fields", async () => {
    const [trace] = await db
      .select()
      .from(schema.traces)
      .where(eq(schema.traces.traceId, TRACE_ID_HEX));

    expect(trace).toBeDefined();
    expect(trace.traceId).toBe(TRACE_ID_HEX);
    expect(trace.tool).toBe("arth-memory-test");
    expect(trace.sessionId).toBe(TEST_SESSION_ID);
    expect(trace.projectId).toBe("pbproject"); // basename of project.cwd
    expect(trace.spanCount).toBeGreaterThanOrEqual(2);
  });

  it("persists span rows with hex span ids and parent linkage", async () => {
    const spanRows = await db
      .select()
      .from(schema.spans)
      .where(eq(schema.spans.traceId, TRACE_ID_HEX));

    expect(spanRows.length).toBe(2);
    const bySpanId = new Map(spanRows.map((s) => [s.spanId, s]));
    expect(bySpanId.get(SPAN_ID_HEX[0])?.name).toBe("session.start");
    expect(bySpanId.get(SPAN_ID_HEX[0])?.parentSpanId).toBeNull();
    expect(bySpanId.get(SPAN_ID_HEX[1])?.name).toBe("tool.use.1");
    expect(bySpanId.get(SPAN_ID_HEX[1])?.parentSpanId).toBe(SPAN_ID_HEX[0]);
  });

  it("is idempotent — re-posting does not create duplicate spans", async () => {
    const response = await postProtobuf("/v1/traces", encodeTracePayload());
    expect(response.status).toBe(202);

    const spanRows = await db
      .select()
      .from(schema.spans)
      .where(eq(schema.spans.traceId, TRACE_ID_HEX));
    expect(spanRows.length).toBe(2);
  });

  it("returns 400 for malformed protobuf", async () => {
    const response = await postProtobuf("/v1/traces", new Uint8Array([0xff, 0xff, 0xff]));
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("Invalid protobuf body");
  });

  // Issue #226 — bodies over the 10 MB cap must be rejected with 413 instead
  // of being buffered unbounded (OOM vector). The 413 must win over the 400
  // "Invalid protobuf body" path even though the junk bytes are also invalid.
  it("returns 413 for an oversized protobuf body (11 MB)", async () => {
    const response = await postProtobuf("/v1/traces", new Uint8Array(11 * 1024 * 1024));
    expect(response.status).toBe(413);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("Payload too large");
  });

  it("still accepts application/json bodies unchanged", async () => {
    const response = await app.request("/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect(response.status).toBe(202);
  });

  it("still returns 400 for invalid JSON bodies", async () => {
    const response = await app.request("/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not-json",
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("Invalid JSON body");
  });
});

// ─── /v1/metrics ──────────────────────────────────────────────────────────────

describe("POST /v1/metrics (application/x-protobuf)", () => {
  it("returns 202 and persists the Sum datapoint", async () => {
    const response = await postProtobuf("/v1/metrics", encodeMetricsPayload());
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toEqual({ partialSuccess: {} });

    const rows = await db
      .select()
      .from(schema.metrics)
      .where(eq(schema.metrics.traceIdAttr, TRACE_ID_HEX));
    expect(rows.length).toBe(1);
    expect(rows[0].metricName).toBe("claude_code.cost.usage");
    expect(rows[0].unit).toBe("USD");
    expect(rows[0].valueDouble).toBeCloseTo(0.0456);
    expect(rows[0].serviceName).toBe("arth-memory-test");
    expect(rows[0].model).toBe("claude-sonnet-4-5");
  });

  it("is idempotent — re-posting the same payload adds no rows", async () => {
    const response = await postProtobuf("/v1/metrics", encodeMetricsPayload());
    expect(response.status).toBe(202);

    const rows = await db
      .select()
      .from(schema.metrics)
      .where(eq(schema.metrics.traceIdAttr, TRACE_ID_HEX));
    expect(rows.length).toBe(1);
  });

  it("returns 400 for malformed protobuf", async () => {
    const response = await postProtobuf("/v1/metrics", new Uint8Array([0xff, 0xff, 0xff]));
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("Invalid protobuf body");
  });

  // Issue #226 — same 10 MB cap as /v1/traces.
  it("returns 413 for an oversized protobuf body (11 MB)", async () => {
    const response = await postProtobuf("/v1/metrics", new Uint8Array(11 * 1024 * 1024));
    expect(response.status).toBe(413);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("Payload too large");
  });
});

// ─── /v1/logs (OTLP/JSON only; protobuf is a clear 415) ───────────────────────

describe("POST /v1/logs", () => {
  it("answers 415 to protobuf bodies instead of silently accepting them", async () => {
    const response = await postProtobuf("/v1/logs", new Uint8Array([0x0a, 0x00]));
    expect(response.status).toBe(415);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("OTLP/protobuf logs are not supported");
    expect(body.error).toContain("http/json");
  });

  it("stores the T0.1 JSON fixture (api_request / api_error / api_retries_exhausted only) with 202", async () => {
    const payload = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "run-explorer", "otlp-logs-t0.json"), "utf8"),
    ) as unknown;
    const sessions = [
      ...new Set(
        (payload as { resourceLogs: { scopeLogs: { logRecords: { attributes: { key: string; value: { stringValue?: string } }[] }[] }[] }[] })
          .resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords.flatMap((l) => l.attributes.filter((a) => a.key === "session.id").map((a) => a.value.stringValue!)))),
      ),
    ];
    try {
      const res = await app.request("/v1/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(202);
      const rows = await client`SELECT event_name FROM otel_log_events WHERE session_id = ANY(${sessions})`;
      expect(rows.length).toBe(14 - 3); // 8 real + 6 synthetic records, minus user_prompt / assistant_response / tool_result
      expect(new Set(rows.map((r) => r["event_name"]))).toEqual(new Set(["api_request", "api_error", "api_retries_exhausted"]));
    } finally {
      await client`DELETE FROM otel_log_events WHERE session_id = ANY(${sessions})`;
    }
  });
});
