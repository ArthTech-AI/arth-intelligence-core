/**
 * POST /api/markers/[sessionId]
 *
 * Synthesizes a minimal OTLP span with arth.marker.label attribute and POSTs
 * it to the engine /v1/traces endpoint. This preserves persistNormalized() as
 * the single write path and gives SSE-bus delivery for free.
 *
 * Body: { label: string; timestamp_ns?: string }
 * Returns:
 *   201 { spanId, traceId }
 *   400 { error: "label required" }
 *   404 { error: "Session not found" }
 *   502 { error: "Engine unavailable"; detail?: string }
 */

import { NextResponse } from "next/server";
import { eq, desc, sql, and } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";
import { traces, spans, metrics } from "@/lib/traces-schema";
import { engineAuthHeaders } from "@/lib/engine-auth";
import { sessions as sessionsV1 } from "@arth/engine";

/** Decimal-digit-only validation for timestamp_ns (prevents BigInt crash). */
const DECIMAL_DIGITS_RE = /^\d+$/;

export const dynamic = "force-dynamic";
export const revalidate = 0;

const ENGINE_OTLP_URL =
  process.env.ENGINE_OTLP_URL ?? process.env.ENGINE_URL ?? "http://localhost:4319";

/** Generate a 16-byte hex string (trace id) or 8-byte hex string (span id). */
function hexId(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await params;

  // Parse + validate body
  let label: string | undefined;
  let timestampNs: string | undefined;
  try {
    const body = (await req.json()) as { label?: unknown; timestamp_ns?: unknown };
    label = typeof body.label === "string" ? body.label.trim() : undefined;
    timestampNs = typeof body.timestamp_ns === "string" ? body.timestamp_ns : undefined;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!label) {
    return NextResponse.json({ error: "label required" }, { status: 400 });
  }

  // FIX-2: Validate user-supplied timestamp_ns is a non-negative integer string.
  // BigInt() throws on non-numeric input; reject early with 400.
  if (timestampNs !== undefined && !DECIMAL_DIGITS_RE.test(timestampNs)) {
    return NextResponse.json(
      { error: "timestamp_ns must be a positive integer string" },
      { status: 400 },
    );
  }

  const db = getDb();

  // Verify session exists — look up a trace with matching session_id.
  // FIX-1: Also fetch existing attributes so we can forward them in the OTLP
  // resource.attributes array. The engine upsert does
  //   attributes: COALESCE(EXCLUDED.attributes, traces.attributes)
  // meaning EXCLUDED wins when non-null. If our marker's resource only sends
  // {service.name, session.id}, every other arth.* key (arth.experiment,
  // arth.toolkit, arth.task) gets wiped on the next upsert. Solution: mirror
  // all existing attribute keys into our OTLP body so EXCLUDED == existing.
  let traceRows = await db
    .select({ traceId: traces.traceId, attributes: traces.attributes })
    .from(traces)
    .where(eq(traces.sessionId, sessionId))
    .limit(1);

  // Fallback: if no trace carries this session_id, check sessions_v1. A session
  // can exist there (created by the toolkit's session_start hook) before any
  // OTEL trace lands. In that case we synthesize a new trace_id for the marker
  // so the engine creates a fresh trace row tagged with this session.
  if (traceRows.length === 0) {
    const sessV1Rows = await db
      .select({ id: sessionsV1.id })
      .from(sessionsV1)
      .where(eq(sessionsV1.id, sessionId))
      .limit(1);
    if (sessV1Rows.length === 0) {
      // 3rd fallback: a no-toolkit CC baseline run produces only metrics
      // (cost / token / active-time) keyed by session.id — no trace span and
      // no sessions_v1 row. Without this check the marker would 404 for any
      // pure-baseline session even though we have plenty of data on it.
      //
      // We also pull one sample metric attribute row so we can forward
      // project.name / project.cwd / arth.experiment / arth.observe_only as
      // OTLP resource attributes — without this, the synthesized traces row
      // has no project label or experiment tag, and the Hub shows an empty
      // Project column for the session.
      const metricRows = await db
        .select({ attributes: metrics.attributes })
        .from(metrics)
        .where(eq(metrics.sessionIdAttr, sessionId))
        .limit(1);
      if (metricRows.length === 0) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      // Pre-seed existingAttrs with the metric-side context so the OTLP
      // resource block below carries it into the engine upsert.
      const sampleAttrs = (metricRows[0].attributes ?? {}) as Record<string, unknown>;
      const carried: Record<string, unknown> = {};
      for (const key of [
        "project.name",
        "project.cwd",
        "arth.experiment",
        "arth.observe_only",
        "model",
      ]) {
        if (sampleAttrs[key] !== undefined) carried[key] = sampleAttrs[key];
      }
      traceRows = [
        {
          traceId: `mk_${randomBytes(8).toString("hex")}`,
          attributes: carried,
        },
      ];
    } else {
      // sessions_v1 exists — synthesize without metric carry (toolkit context).
      traceRows = [{ traceId: `mk_${randomBytes(8).toString("hex")}`, attributes: null }];
    }
  }

  const traceId = traceRows[0].traceId;
  const existingAttrs = (traceRows[0].attributes ?? {}) as Record<string, unknown>;

  // Find the last span of this trace to use as parent
  const lastSpanRows = await db
    .select({ spanId: spans.spanId, endNs: spans.endNs })
    .from(spans)
    .where(eq(spans.traceId, traceId))
    .orderBy(desc(spans.endNs))
    .limit(1);

  const parentSpanId = lastSpanRows.length > 0 ? lastSpanRows[0].spanId : null;

  // Build timestamps
  const nowNs = timestampNs ?? (BigInt(Date.now()) * 1_000_000n).toString();
  const startNs = nowNs;
  // 1ms duration for a point-in-time marker
  const endNs = (BigInt(nowNs) + 1_000_000n).toString();

  const markerSpanId = hexId(8);
  const markerTraceId = traceId; // attach to same trace

  // FIX-1: Build resource attributes that include ALL existing trace attributes.
  // This ensures the engine upsert's COALESCE(EXCLUDED.attributes, existing) leaves
  // arth.experiment / arth.toolkit / arth.task untouched.
  function toOtlpAttrValue(v: unknown): Record<string, unknown> {
    if (typeof v === "string") return { stringValue: v };
    if (typeof v === "number") {
      if (Number.isInteger(v)) return { intValue: String(v) };
      return { doubleValue: v };
    }
    if (typeof v === "boolean") return { boolValue: v };
    return { stringValue: String(v) };
  }

  const baseResourceAttrs: Array<{ key: string; value: Record<string, unknown> }> = [
    { key: "service.name", value: { stringValue: "arth-dashboard" } },
    { key: "session.id", value: { stringValue: sessionId } },
  ];

  // Merge in existing attributes — skip keys already in base (service.name, session.id)
  const baseKeys = new Set(baseResourceAttrs.map((a) => a.key));
  for (const [key, val] of Object.entries(existingAttrs)) {
    if (!baseKeys.has(key)) {
      baseResourceAttrs.push({ key, value: toOtlpAttrValue(val) });
    }
  }

  // Synthesize OTLP span JSON
  const otlpBody = {
    resourceSpans: [
      {
        resource: {
          attributes: baseResourceAttrs,
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: markerTraceId,
                spanId: markerSpanId,
                ...(parentSpanId ? { parentSpanId } : {}),
                name: "arth.marker",
                startTimeUnixNano: startNs,
                endTimeUnixNano: endNs,
                attributes: [
                  { key: "arth.marker.label", value: { stringValue: label } },
                  { key: "event.type", value: { stringValue: "marker" } },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  // POST to engine
  try {
    const res = await fetch(`${ENGINE_OTLP_URL}/v1/traces`, {
      method: "POST",
      headers: engineAuthHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(otlpBody),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "unknown");
      return NextResponse.json(
        { error: "Engine unavailable", detail },
        { status: 502 },
      );
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: "Engine unavailable", detail },
      { status: 502 },
    );
  }

  // Synthesized-trace enrichment: when we created the trace ourselves (mk_*),
  // backfill cost_usd from the metrics table so the Hub shows real numbers
  // instead of $0.00. Best-effort — failures here don't block the marker.
  if (markerTraceId.startsWith("mk_")) {
    try {
      const costRow = await db.execute<{ total: number | null; model: string | null }>(sql`
        SELECT
          SUM(value_double)::float AS total,
          (ARRAY_AGG(model) FILTER (WHERE model IS NOT NULL))[1] AS model
        FROM metrics
        WHERE session_id_attr = ${sessionId}
          AND metric_name = 'claude_code.cost.usage'
      `);
      const r = Array.from(costRow)[0];
      if (r && r.total != null && r.total > 0) {
        await db.execute(sql`
          UPDATE traces
          SET
            cost_usd = ${r.total},
            cost_source = 'native_exact',
            model = COALESCE(model, ${r.model})
          WHERE trace_id = ${markerTraceId}
        `);
      }
    } catch {
      // non-fatal — marker already persisted, enrichment is decoration
    }
  }

  return NextResponse.json(
    { spanId: markerSpanId, traceId: markerTraceId },
    { status: 201 },
  );
}
