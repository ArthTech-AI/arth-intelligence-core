/**
 * otel-setup.test.ts — unit tests for the native-OTEL env key builder.
 *
 * Phase 2 of #233: when a service token is given, buildOtelKeys adds
 * OTEL_EXPORTER_OTLP_HEADERS in W3C baggage-octet form. Claude Code's exporter
 * URL-decodes the value, so decodeURIComponent(value) must round-trip to
 * `Bearer <token>` exactly.
 */

import { describe, it, expect } from "vitest";
import { buildOtelKeys } from "../commands/otel-setup.js";

const SIX_KEYS = [
  "CLAUDE_CODE_ENABLE_TELEMETRY",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_METRICS_EXPORTER",
  "OTEL_LOGS_EXPORTER",
  "OTEL_TRACES_EXPORTER",
];

describe("buildOtelKeys", () => {
  it("returns exactly the 6 canonical keys when no token is given", () => {
    const keys = buildOtelKeys();
    expect(Object.keys(keys).sort()).toEqual([...SIX_KEYS].sort());
    expect(keys).not.toHaveProperty("OTEL_EXPORTER_OTLP_HEADERS");
  });

  it("treats an empty-string token as no token", () => {
    expect(buildOtelKeys("")).not.toHaveProperty("OTEL_EXPORTER_OTLP_HEADERS");
  });

  it("adds OTEL_EXPORTER_OTLP_HEADERS with a %20-separated Bearer value", () => {
    const keys = buildOtelKeys("my-jwt-token");
    expect(keys.OTEL_EXPORTER_OTLP_HEADERS).toBe("Authorization=Bearer%20my-jwt-token");
    // The 6 canonical keys are all still present and unchanged.
    for (const k of SIX_KEYS) expect(keys[k]).toBe(buildOtelKeys()[k]);
  });

  it("percent-encodes reserved chars so the env value stays parseable", () => {
    // ',' splits pairs and '=' splits key/value in the W3C env form — a token
    // containing either must not corrupt the header list.
    const keys = buildOtelKeys("a,b=c");
    const value = keys.OTEL_EXPORTER_OTLP_HEADERS;
    expect(value.split(",")).toHaveLength(1);
    expect(value.indexOf("=")).toBe(value.lastIndexOf("="));
  });

  it("round-trips through decodeURIComponent to `Bearer <token>` (what Claude Code's exporter does)", () => {
    const token = "fake.not-a-real-jwt.sig_-"; // obviously fake: only the reserved chars matter
    const value = buildOtelKeys(token).OTEL_EXPORTER_OTLP_HEADERS;
    const [key, raw] = [value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1)];
    expect(key).toBe("Authorization");
    expect(decodeURIComponent(raw)).toBe(`Bearer ${token}`);
  });

  it("does not mutate the shared key template across calls", () => {
    buildOtelKeys("tok");
    expect(buildOtelKeys()).not.toHaveProperty("OTEL_EXPORTER_OTLP_HEADERS");
  });
});
