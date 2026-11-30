/**
 * Unit tests for keepOnlyCostSpans (watcher.ts) — the cost-only span filter used
 * for toolkit-owned sessions.
 *
 * The toolkit hook owns a session's lifecycle/DAG spans but NEVER emits per-turn
 * cost spans; native OTEL only writes a trace-level total. So for hook-covered
 * sessions the watcher must synthesize ONLY the cost-bearing assistant_turn spans
 * (and drop tool_use/lifecycle spans, which the hook already owns) so CAP's
 * classifier can build per-turn turn_cost_facts without competing on the DAG.
 *
 * This guards the invariant: keepOnlyCostSpans keeps exactly the assistant_turn
 * spans and nothing else.
 */
import { describe, it, expect } from "vitest";
import { mapJsonlToOtlp, type JsonlEntry } from "../session-watcher/jsonl-mapper.js";
import { keepOnlyCostSpans } from "../session-watcher/watcher.js";
import type { OtlpKeyValue } from "../ingestion/otlp-normalize.js";

function attrOf(attrs: OtlpKeyValue[] | undefined, key: string): unknown {
  const a = (attrs ?? []).find((x) => x.key === key);
  if (!a) return undefined;
  return a.value.stringValue ?? a.value.intValue ?? a.value.doubleValue ?? a.value.boolValue;
}

// One assistant turn (with cost + a tool_use child) — exercises BOTH span types.
const entries: JsonlEntry[] = [
  {
    type: "assistant",
    uuid: "turn-1",
    timestamp: "2026-06-08T00:00:00.000Z",
    sessionId: "sess-cost-only",
    message: {
      role: "assistant",
      model: "claude-opus-4-8",
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: [
        { type: "text", text: "ok" },
        { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } },
      ],
    },
  } as unknown as JsonlEntry,
];

describe("keepOnlyCostSpans", () => {
  it("full mapper emits BOTH assistant_turn (cost) and tool_use (lifecycle) spans", () => {
    const mapped = mapJsonlToOtlp({ entries, sessionId: "sess-cost-only" });
    const spans = mapped.body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
    const types = spans.map((s) => attrOf(s.attributes, "event_type"));
    expect(types).toContain("assistant_turn");
    expect(types).toContain("tool_use");
  });

  it("keepOnlyCostSpans keeps ONLY assistant_turn spans, drops lifecycle", () => {
    const mapped = mapJsonlToOtlp({ entries, sessionId: "sess-cost-only" });
    const filtered = keepOnlyCostSpans(mapped.body);
    const spans = filtered.body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];

    // Every surviving span is an assistant_turn (cost-bearing)
    expect(spans.length).toBeGreaterThan(0);
    expect(spans.length).toBe(filtered.spanCount);
    for (const s of spans) {
      expect(attrOf(s.attributes, "event_type")).toBe("assistant_turn");
    }
    // No tool_use / lifecycle spans survive
    const hasToolUse = spans.some((s) => attrOf(s.attributes, "event_type") === "tool_use");
    expect(hasToolUse).toBe(false);
    // The cost-bearing span retained its cost.usd (so the classifier still sees cost)
    expect(spans.every((s) => attrOf(s.attributes, "cost.usd") !== undefined)).toBe(true);
    // Resource attrs (session.id) preserved so the synth trace keeps its session
    const resAttrs = filtered.body.resourceSpans?.[0]?.resource?.attributes ?? [];
    expect(attrOf(resAttrs, "session.id")).toBe("sess-cost-only");
  });

  it("is a no-op shape on an empty body", () => {
    const filtered = keepOnlyCostSpans({ resourceSpans: [] });
    expect(filtered.spanCount).toBe(0);
    expect(filtered.body.resourceSpans).toEqual([]);
  });
});
