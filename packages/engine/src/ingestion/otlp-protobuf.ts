/**
 * OTLP HTTP protobuf decoding — accepts `application/x-protobuf` request
 * bodies (ExportTraceServiceRequest / ExportMetricsServiceRequest) and
 * normalizes them into the SAME JS object shape the OTLP/JSON handlers
 * consume, so the existing normalize → persist pipeline runs unchanged.
 *
 * Why this exists: Python's OpenTelemetry SDK (used by arth-memory) only
 * ships an OTLP/HTTP **protobuf** exporter — there is no OTLP/JSON exporter
 * for Python. Before this module the engine 400'd every export from Python
 * services ("Invalid JSON body").
 *
 * Wire-shape parity rules (protobuf decode → OTLP/JSON conventions):
 *   - trace_id / span_id / parent_span_id: bytes → lowercase hex strings
 *   - other bytes (AnyValue.bytes_value, exemplar ids handled by the same
 *     field-name rule): → base64 strings, matching OTLP/JSON encoding
 *   - u/int64 (time_unix_nano, as_int, int_value, …): → decimal strings,
 *     matching what JSON exporters send (handlers BigInt()/Number() them)
 *   - enums (status.code, aggregation_temporality): stay numeric
 *   - unset singular fields are omitted (no proto3 defaults injected)
 *
 * Proto definitions: vendored open-telemetry/opentelemetry-proto @ v1.5.0
 * (packages/engine/protos/), pre-compiled into otlp-proto-descriptor.ts —
 * no runtime .proto parsing, bundles cleanly with tsup.
 */

// Import notes (plain-Node-ESM compatibility, verified against dist build):
// - default import (not named): protobufjs is CJS and Node's ESM named-export
//   detection can't see `Root` statically — `import { Root }` works under
//   vitest/tsup bundling but crashes under plain Node ESM.
// - explicit `/light.js`: protobufjs has no package.json "exports" map, so
//   the extensionless `protobufjs/light` subpath doesn't resolve in Node ESM.
import protobuf from "protobufjs/light.js";
import type { Type } from "protobufjs/light.js";
import descriptor from "./otlp-proto-descriptor.js";
import type { OtlpBody, OtlpMetricsBody } from "./otlp-normalize.js";

// ─── Proto types (compiled once at module load) ───────────────────────────────

const root = protobuf.Root.fromJSON(descriptor);

/** Exported for tests, which use these to ENCODE synthetic request payloads. */
export const traceRequestType: Type = root.lookupType(
  "opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest",
);
export const metricsRequestType: Type = root.lookupType(
  "opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceRequest",
);

// ─── toObject options ─────────────────────────────────────────────────────────
//
// longs: String  → uint64/int64 become decimal strings, exactly like OTLP/JSON
//                  (normalizers parse with BigInt(String(raw)) / Number(raw)).
// enums          → left numeric (default); handlers expect status.code as number.
// bytes          → left as Uint8Array here; converted by convertBytesFields below
//                  (hex for ids, base64 otherwise, per the OTLP/JSON encoding).
// defaults       → false (default): unset fields omitted, like JSON exporters.
const TO_OBJECT_OPTIONS = { longs: String } as const;

// ─── bytes → string conversion ────────────────────────────────────────────────

/** Field names whose bytes are rendered as hex in OTLP/JSON. */
const HEX_BYTE_FIELDS = new Set(["traceId", "spanId", "parentSpanId"]);

function bytesToString(bytes: Uint8Array, fieldName: string | undefined): string {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return fieldName !== undefined && HEX_BYTE_FIELDS.has(fieldName)
    ? buf.toString("hex")
    : buf.toString("base64");
}

/**
 * Recursively convert every Uint8Array in a decoded message tree to the
 * string form OTLP/JSON uses. Empty byte fields (e.g. an explicit empty
 * parent_span_id) are dropped so downstream `?? null` fallbacks behave the
 * same as with JSON bodies.
 */
function convertBytesFields(node: unknown, fieldName?: string): unknown {
  if (node instanceof Uint8Array) return bytesToString(node, fieldName);
  if (Array.isArray(node)) return node.map((item) => convertBytesFields(item, fieldName));
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const converted = convertBytesFields(value, key);
      if (converted === "" && HEX_BYTE_FIELDS.has(key)) continue; // empty id → omit
      out[key] = converted;
    }
    return out;
  }
  return node;
}

// ─── Public decoders ──────────────────────────────────────────────────────────

/**
 * Decode a binary ExportTraceServiceRequest into the OTLP/JSON body shape
 * consumed by `normalizeOtlpBody`. Throws on malformed protobuf.
 */
export function decodeTraceExportRequest(bytes: Uint8Array): OtlpBody {
  const message = traceRequestType.decode(bytes);
  const obj = traceRequestType.toObject(message, TO_OBJECT_OPTIONS);
  return convertBytesFields(obj) as OtlpBody;
}

/**
 * Decode a binary ExportMetricsServiceRequest into the OTLP/JSON body shape
 * consumed by `normalizeOtlpMetrics`. Throws on malformed protobuf.
 */
export function decodeMetricsExportRequest(bytes: Uint8Array): OtlpMetricsBody {
  const message = metricsRequestType.decode(bytes);
  const obj = metricsRequestType.toObject(message, TO_OBJECT_OPTIONS);
  return convertBytesFields(obj) as OtlpMetricsBody;
}
