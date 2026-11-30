/**
 * OTLP ingest routes.
 *
 *   POST /v1/traces        — OpenTelemetry trace batches
 *   POST /v1/metrics       — OpenTelemetry metric batches (cost correlation)
 *   POST /v1/logs          — OpenTelemetry log batches (OTLP/JSON only; api_request/api_error/
 *                            api_retries_exhausted are stored, protobuf gets 415)
 *   POST /api/ingest/jsonl — Hook-span NDJSON ingest
 *
 * /v1/traces and /v1/metrics accept BOTH OTLP/HTTP encodings:
 *   - application/json        (OTLP/JSON — e.g. Claude Code native OTel)
 *   - application/x-protobuf  (OTLP protobuf — e.g. Python OTel SDK, which
 *                              has no JSON exporter; see otlp-protobuf.ts)
 * Any other Content-Type, and any Content-Encoding other than identity, gets 415.
 * /v1/logs accepts OTLP/JSON only: 415 for protobuf, for a non-JSON Content-Type and for any
 * Content-Encoding other than identity; 403 for requests carrying an Origin header.
 * Every ingest route refuses an Origin header (403) in server/host-guard.ts, which
 * runs before these handlers.
 *
 * /v1/traces, /v1/metrics and /v1/logs cap request bodies at OTLP_MAX_BODY_BYTES (10 MB)
 * via hono/body-limit — oversized posts get 413 instead of OOMing the engine.
 * /api/ingest/jsonl gets the same treatment at JSONL_MAX_BODY_BYTES (50 MB) —
 * callers POST whole session JSONL files, which run larger than OTLP batches.
 */

import type { Hono, Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { sql } from "drizzle-orm";
import { metrics } from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { normalizeOtlpBody, normalizeHookSpans } from "../ingestion/otlp-normalize.js";
import type { NormalizeResult, OtlpMetricsBody } from "../ingestion/otlp-normalize.js";
import { normalizeOtlpMetrics } from "../ingestion/otlp-metrics-normalize.js";
import type { NormalizeMetricsResult } from "../ingestion/otlp-metrics-normalize.js";
import { decodeTraceExportRequest, decodeMetricsExportRequest } from "../ingestion/otlp-protobuf.js";
import { correlateCostToTraces, propagateSegmentCost } from "../ingestion/correlate-cost.js";
import { persistNormalized } from "../ingestion/persist.js";
import { ingestOtlpLogs, OtlpLogsShapeError } from "../ingestion/otlp-logs.js";
import { getDb } from "./utils.js";

/**
 * Max OTLP request body size. OTel SDK exporters send batched payloads that
 * are typically a few hundred KB at most (default BatchSpanProcessor batches
 * 512 spans); OTel Collector receivers commonly cap bodies at 4–32 MB. 10 MB
 * is generous for legitimate batched telemetry while bounding worst-case
 * ingest memory — without it, `arrayBuffer()`/`json()` buffer a multi-GB POST
 * unbounded and OOM the engine (issue #226).
 */
const OTLP_MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Body-size cap middleware for the OTLP ingest routes. Two enforcement paths
 * (hono/body-limit):
 *   - Content-Length present → rejected up front via `onError` (413 JSON).
 *   - No Content-Length (chunked/streamed) → the body stream is wrapped and
 *     byte-counted; exceeding the cap errors the stream, which surfaces in
 *     `readOtlpBody` as a `BodyLimitError` → 413 JSON (see below).
 */
const otlpBodyLimit = bodyLimit({
  maxSize: OTLP_MAX_BODY_BYTES,
  onError: (c) => c.json({ error: "Payload too large" }, 413),
});

/** Streamed-body overflow from hono/body-limit (no Content-Length header). */
function isBodyLimitError(err: unknown): boolean {
  return err instanceof Error && err.name === "BodyLimitError";
}

/**
 * Max /api/ingest/jsonl request body size. Callers POST whole files unchunked:
 * the claude-agents backfill (install-arth-otel.sh) curls each Claude Code
 * session JSONL from ~/.claude/projects with `--data-binary "@$file"`, and
 * real session transcripts reach tens of MB (35 MB observed). 50 MB headrooms
 * legitimate session files while bounding worst-case ingest memory — without
 * it, `c.req.text()` buffers a multi-GB POST unbounded and OOMs the engine
 * (issue #228, same class as #226).
 */
const JSONL_MAX_BODY_BYTES = 50 * 1024 * 1024;

/** Body-size cap middleware for /api/ingest/jsonl — same two-path enforcement as `otlpBodyLimit`. */
const jsonlBodyLimit = bodyLimit({
  maxSize: JSONL_MAX_BODY_BYTES,
  onError: (c) => c.json({ error: "Payload too large" }, 413),
});

/**
 * Read an OTLP request body as either JSON (`application/json`, the historic
 * default) or binary protobuf (`application/x-protobuf`, what Python OTel SDK
 * exporters send — Python has no OTLP/JSON exporter). Both paths return the
 * same OTLP/JSON-shaped JS object, so the downstream normalize → persist
 * pipeline is shared and unchanged.
 */
async function readOtlpBody(
  c: Context,
  decodeProtobuf: (bytes: Uint8Array) => unknown,
): Promise<{ ok: true; body: unknown } | { ok: false; error: string; status: 400 | 413 | 415 }> {
  // Same Content-Encoding rule as /v1/logs: no decompression here, so gzip would only fail later as 400.
  const encoding = (c.req.header("content-encoding") ?? "").trim().toLowerCase();
  if (encoding !== "" && encoding !== "identity") {
    return {
      ok: false,
      error: `Content-Encoding ${encoding} not supported; set OTEL_EXPORTER_OTLP_COMPRESSION=none`,
      status: 415,
    };
  }
  // Only the two OTLP/HTTP encodings this reader decodes. Anything else (text/plain,
  // form types a cross-site page can send without a preflight, a missing type) is 415.
  const contentType = (c.req.header("content-type") ?? "").trim().toLowerCase();
  const isProtobuf = contentType.startsWith("application/x-protobuf");
  if (!isProtobuf && !contentType.startsWith("application/json")) {
    return {
      ok: false,
      error: "Content-Type must be application/json (OTLP/JSON) or application/x-protobuf (OTLP/protobuf)",
      status: 415,
    };
  }
  if (isProtobuf) {
    try {
      const raw = new Uint8Array(await c.req.arrayBuffer());
      return { ok: true, body: decodeProtobuf(raw) };
    } catch (err) {
      if (isBodyLimitError(err)) {
        return { ok: false, error: "Payload too large", status: 413 };
      }
      return { ok: false, error: "Invalid protobuf body", status: 400 };
    }
  }
  try {
    return { ok: true, body: await c.req.json() };
  } catch (err) {
    if (isBodyLimitError(err)) {
      return { ok: false, error: "Payload too large", status: 413 };
    }
    return { ok: false, error: "Invalid JSON body", status: 400 };
  }
}

export function registerOtlpRoutes(app: Hono): void {
  // ─── OTLP receiver ───────────────────────────────────────────────────────────

  app.post("/v1/traces", otlpBodyLimit, async (c) => {
    const startMs = Date.now();
    const read = await readOtlpBody(c, decodeTraceExportRequest);
    if (!read.ok) {
      return c.json({ error: read.error }, read.status);
    }
    const body = read.body;

    if (!body || typeof body !== "object") {
      return c.json({ error: "Body must be a JSON object" }, 400);
    }

    // Validate minimal OTLP shape
    const otlpBody = body as Record<string, unknown>;
    if (!Array.isArray(otlpBody.resourceSpans)) {
      return c.json({ error: "Missing resourceSpans array" }, 400);
    }

    let result: NormalizeResult;
    try {
      result = normalizeOtlpBody(otlpBody as Parameters<typeof normalizeOtlpBody>[0]);
    } catch (err) {
      return c.json({ error: `Normalization failed: ${String(err)}` }, 400);
    }

    try {
      await persistNormalized(getDb(), result);
    } catch (err) {
      console.error("[otlp] DB write failed:", String(err));
      return c.json({ error: "Database write failed" }, 500);
    }

    const spanCount = result.spans.length;
    const traceIds = [...result.traces.keys()];
    const ms = Date.now() - startMs;
    console.log(`ingest traceId=${traceIds[0] ?? "none"}… spans=${spanCount} ms=${ms}`);

    return c.json({ partialSuccess: {} }, 202);
  });

  // ─── OTLP metrics receiver ────────────────────────────────────────────────────

  app.post("/v1/metrics", otlpBodyLimit, async (c) => {
    const read = await readOtlpBody(c, decodeMetricsExportRequest);
    if (!read.ok) {
      return c.json({ error: read.error }, read.status);
    }
    const body = read.body as OtlpMetricsBody;

    if (!body || !Array.isArray(body.resourceMetrics)) {
      return c.json({ error: "Missing resourceMetrics array" }, 400);
    }

    // Same guard as the traces path — a malformed JSON body (e.g.
    // `asInt: "abc"` → BigInt() SyntaxError) is a client error, not a crash.
    // Protobuf bodies can't trigger this (the decoder enforces field types);
    // JSON bodies can (issue #226).
    let normalized: NormalizeMetricsResult;
    try {
      normalized = normalizeOtlpMetrics(body);
    } catch (err) {
      return c.json({ error: `Normalization failed: ${String(err)}` }, 400);
    }

    // If there are no data points and nothing was rejected, return early
    if (normalized.datapoints.length === 0 && normalized.rejectedDataPoints === 0) {
      return c.json({ partialSuccess: {} }, 202);
    }

    if (normalized.datapoints.length > 0) {
      try {
        await getDb().transaction(async (tx) => {
          // Bulk insert with idempotency (ON CONFLICT DO NOTHING on dedup index).
          // RETURNING the dedup tuple (metric_name, time_unix_nano, attributes_hash)
          // so we can filter the input down to the rows that were ACTUALLY inserted.
          // Without this filter, a client retry would re-run correlateCostToTraces
          // over the same datapoints — ON CONFLICT skips the second insert but
          // correlation would double-count cost (red-team ATTACK-1).
          const insertedRows = await tx
            .insert(metrics)
            .values(
              normalized.datapoints.map((dp) => ({
                id: crypto.randomUUID(),
                metricName: dp.metricName,
                unit: dp.unit,
                valueDouble: dp.valueDouble,
                valueInt: dp.valueInt,
                timeUnixNano: dp.timeUnixNano,
                startTimeUnixNano: dp.startTimeUnixNano,
                serviceName: dp.serviceName,
                traceIdAttr: dp.traceIdAttr,
                sessionIdAttr: dp.sessionIdAttr,
                model: dp.model,
                attributes: dp.attributes,
                attributesHash: dp.attributesHash,
                ingestedAt: new Date(),
              })),
            )
            .onConflictDoNothing()
            .returning({
              metricName: metrics.metricName,
              timeUnixNano: metrics.timeUnixNano,
              attributesHash: metrics.attributesHash,
            });

          // Build a lookup of newly-inserted dedup tuples and filter the input.
          const insertedKeys = new Set(
            insertedRows.map((r) => `${r.metricName}|${String(r.timeUnixNano)}|${r.attributesHash}`),
          );
          const newDatapoints = normalized.datapoints.filter((dp) =>
            insertedKeys.has(`${dp.metricName}|${dp.timeUnixNano.toString()}|${dp.attributesHash}`),
          );

          // Denormalize cost into traces.cost_usd in the SAME transaction —
          // ONLY for rows that were actually inserted this call.
          if (newDatapoints.length > 0) {
            const touchedTraceIds = await correlateCostToTraces(
              tx as unknown as EngineDb,
              newDatapoints,
            );
            // Bug #57 / M1.2 — roll the new per-trace costs up into the
            // session_segments rows that reference them, so the dashboard's
            // per-segment cost matches SUM(traces.cost_usd) for the segment's
            // trace_ids. Same-tx — no observable inconsistency window.
            if (touchedTraceIds.size > 0) {
              await propagateSegmentCost(tx as unknown as EngineDb, touchedTraceIds);
            }
          }
        });
      } catch (err) {
        console.error("[v1/metrics] DB write failed:", err instanceof Error ? err.message : String(err));
        return c.json({ error: "Database write failed" }, 500);
      }
    }

    return c.json(
      { partialSuccess: normalized.rejectedDataPoints > 0 ? { rejectedDataPoints: normalized.rejectedDataPoints } : {} },
      202,
    );
  });

  // ─── OTLP logs receiver (Run Explorer: latency, TTFT, errors) ─────────────────
  // OTLP/JSON only (T0 captures). Protobuf is rejected with a clear 415, never a silent 200.
  app.post("/v1/logs", otlpBodyLimit, async (c) => {
    // Browsers always send Origin; OTEL exporters never do. A cross-site page must not be able to write here.
    if (c.req.header("origin") !== undefined) {
      return c.json({ error: "Requests carrying an Origin header are refused" }, 403);
    }
    const encoding = (c.req.header("content-encoding") ?? "").trim().toLowerCase();
    if (encoding !== "" && encoding !== "identity") {
      return c.json(
        { error: `Content-Encoding ${encoding} not supported; set OTEL_EXPORTER_OTLP_COMPRESSION=none` },
        415,
      );
    }
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    if (contentType.startsWith("application/x-protobuf") || contentType.startsWith("application/protobuf")) {
      return c.json(
        {
          error:
            "OTLP/protobuf logs are not supported; export OTLP/JSON (OTEL_EXPORTER_OTLP_PROTOCOL=http/json, see `arth otel-setup`)",
        },
        415,
      );
    }
    if (!contentType.startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json (OTLP/JSON)" }, 415);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      if (isBodyLimitError(err)) return c.json({ error: "Payload too large" }, 413);
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    let result: Awaited<ReturnType<typeof ingestOtlpLogs>>;
    try {
      result = await ingestOtlpLogs(getDb(), body);
    } catch (err) {
      if (err instanceof OtlpLogsShapeError) return c.json({ error: err.message }, 400);
      console.error("[v1/logs] DB write failed:", err instanceof Error ? err.message : String(err));
      return c.json({ error: "Database write failed" }, 500);
    }
    // Response contract (documented superset): OTLP `partialSuccess` (rejectedLogRecords only when records were
    // refused) plus the ingest counts; exporters read only partialSuccess. Same body on the cloud twin (status 200).
    return c.json(
      { partialSuccess: result.rejected > 0 ? { rejectedLogRecords: result.rejected } : {}, ...result },
      202,
    );
  });

  // ─── JSONL ingestion (hook spans.jsonl) ──────────────────────────────────────

  app.post("/api/ingest/jsonl", jsonlBodyLimit, async (c) => {
    // Body: NDJSON lines of HookSpanLine, optionally with a root object as first line
    // Header X-Root-Trace-Id and X-Session-Id can supply trace context
    const startMs = Date.now();
    let rawBody: string;
    try {
      rawBody = await c.req.text();
    } catch (err) {
      // Streamed (no Content-Length) overflow surfaces here, not in onError.
      if (isBodyLimitError(err)) {
        return c.json({ error: "Payload too large" }, 413);
      }
      return c.json({ error: "Could not read body" }, 400);
    }

    const lines = rawBody.split("\n").filter((l) => l.trim() !== "");
    if (lines.length === 0) return c.json({ error: "Empty body" }, 400);

    // Parse all lines
    const parsed: Record<string, unknown>[] = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        return c.json({ error: `Invalid JSON line: ${line.slice(0, 80)}` }, 400);
      }
    }

    // First line might be a root descriptor
    let rootObj: Record<string, unknown> | null = null;
    let spanLines: Record<string, unknown>[] = parsed;

    const first = parsed[0];
    if (first && "session_id" in first && !("name" in first)) {
      rootObj = first as Record<string, unknown>;
      spanLines = parsed.slice(1);
    }

    const root = {
      trace_id: String(rootObj?.trace_id ?? c.req.header("X-Root-Trace-Id") ?? ""),
      span_id: String(rootObj?.span_id ?? ""),
      session_id: String(rootObj?.session_id ?? c.req.header("X-Session-Id") ?? "") || null,
      project_dir: String(rootObj?.project_dir ?? "") || null,
    };

    if (!root.trace_id) {
      return c.json({ error: "Cannot determine trace_id (missing root or X-Root-Trace-Id header)" }, 400);
    }

    const hookLines = spanLines.map((l) => ({
      name: String(l.name ?? "unknown"),
      trace_id: String(l.trace_id ?? root.trace_id),
      span_id: String(l.span_id ?? ""),
      start_ns: Number(l.start_ns ?? 0),
      end_ns: Number(l.end_ns ?? 0),
      attrs: (l.attrs as Record<string, unknown> | undefined) ?? {},
    }));

    const result = normalizeHookSpans(hookLines, root);

    try {
      await persistNormalized(getDb(), result);
    } catch (err) {
      console.error("[api/ingest/jsonl] DB write failed:", String(err));
      return c.json({ error: "Database write failed" }, 500);
    }

    const ms = Date.now() - startMs;
    console.log(
      `ingest jsonl traceId=${root.trace_id}… spans=${result.spans.length} ms=${ms}`,
    );
    return c.json({ traceId: root.trace_id, spansIngested: result.spans.length }, 202);
  });
}
