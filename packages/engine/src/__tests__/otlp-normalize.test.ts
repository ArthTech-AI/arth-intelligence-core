import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeOtlpBody, normalizeHookSpans } from "../ingestion/otlp-normalize.js";
import type { OtlpBody, HookSpanLine, HookRootFile } from "../ingestion/otlp-normalize.js";

const FIXTURES = join(new URL(import.meta.url).pathname, "../../ingestion/__fixtures__");

// ─── OTLP wire format tests ───────────────────────────────────────────────────

describe("normalizeOtlpBody", () => {
  it("handles empty resourceSpans", () => {
    const result = normalizeOtlpBody({ resourceSpans: [] });
    expect(result.traces.size).toBe(0);
    expect(result.spans).toHaveLength(0);
  });

  it("returns empty result for resourceSpans with no scopes", () => {
    const body: OtlpBody = {
      resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [] }],
    };
    const result = normalizeOtlpBody(body);
    expect(result.traces.size).toBe(0);
    expect(result.spans).toHaveLength(0);
  });

  it("parses a single span correctly", () => {
    const body: OtlpBody = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "claude-agents" } },
              { key: "session.id", value: { stringValue: "sess-123" } },
              { key: "project.cwd", value: { stringValue: "/home/user/project" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aabbccddeeff00112233445566778899",
                  spanId: "0011223344556677",
                  name: "tool.use",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  attributes: [
                    { key: "tool.name", value: { stringValue: "Read" } },
                    { key: "event.type", value: { stringValue: "tool_use" } },
                  ],
                  status: { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    };

    const result = normalizeOtlpBody(body);
    expect(result.spans).toHaveLength(1);
    expect(result.traces.size).toBe(1);

    const span = result.spans[0];
    expect(span.spanId).toBe("0011223344556677");
    expect(span.traceId).toBe("aabbccddeeff00112233445566778899");
    expect(span.name).toBe("tool.use");
    // Status code stored in attributes._status_code since spans table has no status_code column
    expect(span.attributes?.["_status_code"]).toBe("OK");
    expect(span.durationMs).toBe(1000);
    expect(span.eventType).toBe("tool_use");
    expect(span.attributes?.["tool.name"]).toBe("Read");

    const trace = result.traces.get("aabbccddeeff00112233445566778899")!;
    expect(trace.tool).toBe("claude-agents");
    expect(trace.sessionId).toBe("sess-123");
    // post-PR #115: normalizer derives basename(project.cwd) so it matches projects.id
    expect(trace.projectId).toBe("project");
    expect(trace.spanCount).toBe(1);
    expect(trace.durationMs).toBe(1000);
  });

  it("aggregates multiple spans for the same trace", () => {
    const body: OtlpBody = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "trace001",
                  spanId: "span001",
                  name: "span.a",
                  startTimeUnixNano: "1000000000",
                  endTimeUnixNano: "2000000000",
                  status: {},
                },
                {
                  traceId: "trace001",
                  spanId: "span002",
                  name: "span.b",
                  startTimeUnixNano: "3000000000",
                  endTimeUnixNano: "5000000000",
                  status: {},
                },
              ],
            },
          ],
        },
      ],
    };

    const result = normalizeOtlpBody(body);
    expect(result.spans).toHaveLength(2);
    expect(result.traces.size).toBe(1);

    const trace = result.traces.get("trace001")!;
    expect(trace.spanCount).toBe(2);
    // startedAt should be min of both spans: 1_000_000_000 ns = 1000ms
    expect(trace.startedAt!.getTime()).toBe(1000);
    // endedAt should be max of both spans: 5_000_000_000 ns = 5000ms
    expect(trace.endedAt!.getTime()).toBe(5000);
  });

  it("flattens OTLP attribute types correctly", () => {
    const body: OtlpBody = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "trace002",
                  spanId: "span003",
                  name: "test",
                  startTimeUnixNano: "1000000000",
                  endTimeUnixNano: "2000000000",
                  attributes: [
                    { key: "str_val", value: { stringValue: "hello" } },
                    { key: "int_val", value: { intValue: 42 } },
                    { key: "bool_val", value: { boolValue: true } },
                    { key: "float_val", value: { doubleValue: 3.14 } },
                  ],
                  status: {},
                },
              ],
            },
          ],
        },
      ],
    };

    const result = normalizeOtlpBody(body);
    const attrs = result.spans[0].attributes!;
    expect(attrs.str_val).toBe("hello");
    expect(attrs.int_val).toBe(42);
    expect(attrs.bool_val).toBe(true);
    expect(attrs.float_val).toBeCloseTo(3.14);
  });

  it("spike fixture parses without throwing (empty resourceSpans)", () => {
    const raw = readFileSync(join(FIXTURES, "otlp-trace-spike.json"), "utf8");
    const envelope = JSON.parse(raw) as Record<string, unknown>;
    const body = (envelope.payload ?? envelope) as OtlpBody;
    const result = normalizeOtlpBody(body);
    // The spike fixture has empty resourceSpans, so no spans expected
    expect(result.spans).toHaveLength(0);
    expect(result.traces.size).toBe(0);
  });
});

// ─── Hook spans.jsonl tests ───────────────────────────────────────────────────

describe("normalizeHookSpans", () => {
  const root: HookRootFile = {
    trace_id: "359dadc0caa451008c4399d6d29c8112",
    span_id: "3314433aa7ad852e",
    session_id: "06ffc686-1c49-4050-b78a-c7e8fe8c6e69",
    project_dir: "/home/dev/work/claude-agents/.claude/worktrees/admiring-maxwell",
  };

  it("handles empty span lines", () => {
    const result = normalizeHookSpans([], root);
    expect(result.spans).toHaveLength(0);
    expect(result.traces.size).toBe(0);
  });

  it("parses hook spans correctly", () => {
    const lines: HookSpanLine[] = [
      {
        name: "session.start",
        trace_id: "359dadc0caa451008c4399d6d29c8112",
        span_id: "3314433aa7ad852e",
        start_ns: 1776152086894816000,
        end_ns: 1776152086894816000,
        attrs: { "session.id": "06ffc686-1c49-4050-b78a-c7e8fe8c6e69", "event.type": "SessionStart" },
      },
      {
        name: "tool.use",
        trace_id: "359dadc0caa451008c4399d6d29c8112",
        span_id: "aabbccddee112233",
        start_ns: 1776152090000000000,
        end_ns: 1776152090500000000,
        attrs: { "tool.name": "Read", "event.type": "tool_use" },
      },
    ];

    const result = normalizeHookSpans(lines, root);
    expect(result.spans).toHaveLength(2);
    expect(result.traces.size).toBe(1);

    const trace = result.traces.get(root.trace_id)!;
    expect(trace.sessionId).toBe(root.session_id);
    // post-PR #115: hook normalizer also derives basename for consistency
    expect(trace.projectId).toBe("admiring-maxwell");
    expect(trace.spanCount).toBe(2);

    const toolSpan = result.spans.find((s) => s.name === "tool.use")!;
    expect(toolSpan.eventType).toBe("tool_use");
    expect(toolSpan.durationMs).toBe(500);
  });

  it("reads sample fixture file", () => {
    const rawLines = readFileSync(join(FIXTURES, "hook-spans-sample.jsonl"), "utf8");
    const rawRoot = readFileSync(join(FIXTURES, "hook-root-sample.json"), "utf8");

    const rootData = JSON.parse(rawRoot) as HookRootFile;
    const lines: HookSpanLine[] = rawLines
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => {
        const obj = JSON.parse(l) as Record<string, unknown>;
        return {
          name: String(obj.name ?? "unknown"),
          trace_id: String(obj.trace_id ?? rootData.trace_id),
          span_id: String(obj.span_id ?? ""),
          start_ns: Number(obj.start_ns ?? 0),
          end_ns: Number(obj.end_ns ?? 0),
          attrs: (obj.attrs as Record<string, unknown>) ?? {},
        };
      });

    const result = normalizeHookSpans(lines, rootData);
    expect(result.spans.length).toBeGreaterThan(0);
    expect(result.traces.size).toBe(1);
  });
});
