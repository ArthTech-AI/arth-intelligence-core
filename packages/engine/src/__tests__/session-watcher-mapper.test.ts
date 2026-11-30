/**
 * Unit tests for jsonl-mapper.ts — the pure CC-JSONL → OTLP mapper that the
 * session-watcher uses to synthesize spans for no-toolkit sessions.
 *
 * Covers:
 *   - empty input
 *   - single assistant turn (verifies trace + turn span + cost)
 *   - assistant turn with tool_use → child span
 *   - Skill tool_use sets skill_name attribute (so /experiments slashCommands counts it)
 *   - Agent tool_use sets agent_name attribute
 *   - Sidechain entries inherit agent_name from parent Agent invocation
 *   - Deterministic IDs: re-mapping the same input twice yields identical IDs
 */

import { describe, it, expect } from "vitest";
import { computeTurnCost, mapJsonlToOtlp, type JsonlEntry } from "../session-watcher/jsonl-mapper.js";
import type { OtlpKeyValue } from "../ingestion/otlp-normalize.js";

function attrMap(attrs: OtlpKeyValue[] = []): Record<string, unknown> {
  const m: Record<string, unknown> = {};
  for (const a of attrs) {
    const v = a.value;
    m[a.key] = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue;
  }
  return m;
}

describe("jsonl-mapper", () => {
  it("returns empty body for empty entries", () => {
    const out = mapJsonlToOtlp({ entries: [] });
    expect(out.sessionId).toBeNull();
    expect(out.spanCount).toBe(0);
    expect(out.body.resourceSpans).toEqual([]);
  });

  it("maps a single assistant turn into a trace + turn span with usage attrs", () => {
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "s-1",
        uuid: "u-1",
        parentUuid: null,
        cwd: "/repo/x",
        gitBranch: "main",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 100,
            output_tokens: 200,
            cache_creation_input_tokens: 5000,
            cache_read_input_tokens: 1000,
          },
          content: [{ type: "text", text: "hello" }],
        },
      } as JsonlEntry,
    ];

    const out = mapJsonlToOtlp({ entries });
    expect(out.sessionId).toBe("s-1");
    expect(out.spanCount).toBe(1);
    const rs = out.body.resourceSpans![0];
    const span = rs.scopeSpans![0].spans![0];

    // A1-source: the turn span is named "assistant.message" (lifecycle), not the
    // model — the model lives in the `model` attribute.
    expect(span.name).toBe("assistant.message");
    const aMap = attrMap(span.attributes!);
    expect(aMap.event_type).toBe("assistant_turn");
    expect(aMap.model).toBe("claude-sonnet-4-6");
    expect(aMap.input_tokens).toBe("100");
    expect(aMap.output_tokens).toBe("200");
    expect(aMap.cache_creation_input_tokens).toBe("5000");
    expect(aMap.cache_read_input_tokens).toBe("1000");
    expect(aMap.cwd).toBe("/repo/x");
    expect(aMap.git_branch).toBe("main");
    // A5: assistant text → narrative teaser.
    expect(aMap["assistant.message_teaser"]).toBe("hello");
    // claude-sonnet-4-6 (rate card): input 3.0/M, output 15.0/M, 5m cacheWrite 3.75/M (unsplit), cacheRead 0.3/M
    // = (100*3 + 200*15)/1M + (5000*3.75 + 1000*0.3)/1M
    // = (300+3000)/1M + (18750+300)/1M
    // = 0.0033 + 0.01905 = 0.02235
    expect((aMap["cost.usd"] as number)).toBeCloseTo(0.02235, 5);
  });

  it("A5: emits a user.prompt span for string content, not for tool_result arrays", () => {
    const entries: JsonlEntry[] = [
      {
        type: "user", sessionId: "s-p", uuid: "up-1", parentUuid: null,
        timestamp: "2026-05-16T20:00:00.000Z",
        message: { content: "can we add linkedin to this flow" },
      } as JsonlEntry,
      {
        type: "user", sessionId: "s-p", uuid: "up-2", parentUuid: "up-1",
        timestamp: "2026-05-16T20:00:05.000Z",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    const spans = out.body.resourceSpans![0].scopeSpans![0].spans!;
    const prompts = spans.filter((s) => s.name === "user.prompt");
    // Exactly one prompt span — the string-content entry, NOT the tool_result one.
    expect(prompts.length).toBe(1);
    expect(attrMap(prompts[0].attributes!)["user.prompt_teaser"]).toBe("can we add linkedin to this flow");
  });

  it("emits a child span for each tool_use block inside an assistant turn", () => {
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "s-2",
        uuid: "u-1",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [
            { type: "tool_use", id: "tu-bash-1", name: "Bash", input: { command: "ls" } },
            { type: "tool_use", id: "tu-read-1", name: "Read", input: { path: "/foo" } },
          ],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    expect(out.spanCount).toBe(3); // 1 turn + 2 tool_use children
    const spans = out.body.resourceSpans![0].scopeSpans![0].spans!;
    const tools = spans.filter((s) => attrMap(s.attributes!).event_type === "tool_use");
    expect(tools).toHaveLength(2);
    expect(tools.map((s) => attrMap(s.attributes!)["tool.name"]).sort()).toEqual(["Bash", "Read"]);
    // Both child spans have the turn span as parent
    const turn = spans.find((s) => attrMap(s.attributes!).event_type === "assistant_turn")!;
    for (const tool of tools) {
      expect(tool.parentSpanId).toBe(turn.spanId);
    }
  });

  it("sets skill_name attribute for Skill tool_use (so /experiments slashCommands counts it)", () => {
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "s-3",
        uuid: "u-1",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "tu-skill-1", name: "Skill", input: { skill: "prime:qa", args: "commit" } }],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    const spans = out.body.resourceSpans![0].scopeSpans![0].spans!;
    const tool = spans.find((s) => attrMap(s.attributes!)["tool.name"] === "Skill")!;
    expect(attrMap(tool.attributes!).skill_name).toBe("prime:qa");
  });

  it("sets agent_name attribute for Agent tool_use", () => {
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "s-4",
        uuid: "u-1",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "tu-agent-1", name: "Agent", input: { subagent_type: "Explore", description: "scan code" } }],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    const spans = out.body.resourceSpans![0].scopeSpans![0].spans!;
    const tool = spans.find((s) => attrMap(s.attributes!)["tool.name"] === "Agent")!;
    expect(attrMap(tool.attributes!).agent_name).toBe("Explore");
  });

  it("propagates agent_name to subagent turns via parentUuid traversal", () => {
    // Parent turn invokes Agent. Subagent's first turn has parentUuid pointing
    // at the parent turn. Expect the subagent turn's span to carry agent_name.
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "s-5",
        uuid: "u-parent-1",
        parentUuid: null,
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "tu-agent-1", name: "Agent", input: { subagent_type: "frontend" } }],
        },
      } as JsonlEntry,
      {
        type: "assistant",
        sessionId: "s-5",
        uuid: "u-sub-1",
        parentUuid: "u-parent-1",
        isSidechain: true,
        timestamp: "2026-05-16T20:00:05.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "tu-read-1", name: "Read", input: { path: "/foo" } }],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    const spans = out.body.resourceSpans![0].scopeSpans![0].spans!;
    // Subagent turn span (the one whose start_time matches the sub turn)
    const subTurn = spans.find(
      (s) => attrMap(s.attributes!).event_type === "assistant_turn" && s.startTimeUnixNano === String(Date.parse("2026-05-16T20:00:05.000Z") * 1_000_000),
    );
    expect(subTurn).toBeDefined();
    expect(attrMap(subTurn!.attributes!).agent_name).toBe("frontend");
    // The Read tool_use under the subagent turn should also carry agent_name (inherited)
    const subRead = spans.find((s) => attrMap(s.attributes!)["tool.name"] === "Read")!;
    expect(attrMap(subRead.attributes!).agent_name).toBe("frontend");
  });

  it("produces deterministic IDs across calls", () => {
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "s-det",
        uuid: "u-1",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } }],
        },
      } as JsonlEntry,
    ];
    const a = mapJsonlToOtlp({ entries });
    const b = mapJsonlToOtlp({ entries });
    const aSpans = a.body.resourceSpans![0].scopeSpans![0].spans!;
    const bSpans = b.body.resourceSpans![0].scopeSpans![0].spans!;
    expect(aSpans.map((s) => s.spanId)).toEqual(bSpans.map((s) => s.spanId));
    expect(aSpans.map((s) => s.traceId)).toEqual(bSpans.map((s) => s.traceId));
  });

  it("attaches resource attrs (project.name, arth.experiment)", () => {
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "s-res",
        uuid: "u-1",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({
      entries,
      resourceAttrs: { "project.name": "acme-app", "arth.experiment": "no-toolkit-1234" },
    });
    const resAttrs = attrMap(out.body.resourceSpans![0].resource!.attributes!);
    expect(resAttrs["service.name"]).toBe("claude-code-jsonl-synth");
    expect(resAttrs["project.name"]).toBe("acme-app");
    expect(resAttrs["arth.experiment"]).toBe("no-toolkit-1234");
  });

  it("derives project.cwd + project.name from JSONL cwd field when not in resourceAttrs", () => {
    const entries: JsonlEntry[] = [
      {
        type: "user",
        sessionId: "s-derived",
        uuid: "u-0",
        cwd: "/home/me/code/acme-app",
        gitBranch: "fix/auth-bug",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: { content: [{ type: "text", text: "investigate the failing login flow" }] },
      } as JsonlEntry,
      {
        type: "assistant",
        sessionId: "s-derived",
        uuid: "u-1",
        cwd: "/home/me/code/acme-app",
        gitBranch: "fix/auth-bug",
        timestamp: "2026-05-16T20:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    const resAttrs = attrMap(out.body.resourceSpans![0].resource!.attributes!);
    expect(resAttrs["project.cwd"]).toBe("/home/me/code/acme-app");
    expect(resAttrs["project.name"]).toBe("acme-app");
    expect(resAttrs["git.branch"]).toBe("fix/auth-bug");
  });

  it("auto-generates arth.experiment tag when caller does not pass one", () => {
    const entries: JsonlEntry[] = [
      {
        type: "user",
        sessionId: "s-auto",
        uuid: "u-0",
        cwd: "/home/me/code/acme-app",
        gitBranch: "fix/auth-bug",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: { content: [{ type: "text", text: "investigate the failing login flow" }] },
      } as JsonlEntry,
      {
        type: "assistant",
        sessionId: "s-auto",
        uuid: "u-1",
        timestamp: "2026-05-16T20:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    const resAttrs = attrMap(out.body.resourceSpans![0].resource!.attributes!);
    // Format: auto-baseline-<gitBranch slugified>-<first-prompt slugified, ≤30 chars>-<unix>
    expect(resAttrs["arth.experiment"]).toMatch(/^auto-baseline-fix-auth-bug-investigate-the-failing-login-?-?\d+$/);
  });

  it("caller-supplied arth.experiment overrides the auto-tag", () => {
    const entries: JsonlEntry[] = [
      {
        type: "user",
        sessionId: "s-override",
        uuid: "u-0",
        cwd: "/home/me/code/acme-app",
        gitBranch: "main",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: { content: [{ type: "text", text: "ship the release" }] },
      } as JsonlEntry,
      {
        type: "assistant",
        sessionId: "s-override",
        uuid: "u-1",
        timestamp: "2026-05-16T20:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({
      entries,
      resourceAttrs: { "arth.experiment": "acme-toolkit-explicit" },
    });
    const resAttrs = attrMap(out.body.resourceSpans![0].resource!.attributes!);
    expect(resAttrs["arth.experiment"]).toBe("acme-toolkit-explicit");
  });

  it("ARTH_AUTO_EXPERIMENT_DISABLED=1 disables auto-tag generation", () => {
    const prev = process.env.ARTH_AUTO_EXPERIMENT_DISABLED;
    process.env.ARTH_AUTO_EXPERIMENT_DISABLED = "1";
    try {
      const entries: JsonlEntry[] = [
        {
          type: "user",
          sessionId: "s-optout",
          uuid: "u-0",
          cwd: "/home/me/code/acme-app",
          gitBranch: "main",
          timestamp: "2026-05-16T20:00:00.000Z",
          message: { content: [{ type: "text", text: "hello" }] },
        } as JsonlEntry,
        {
          type: "assistant",
          sessionId: "s-optout",
          uuid: "u-1",
          timestamp: "2026-05-16T20:00:01.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-7",
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [],
          },
        } as JsonlEntry,
      ];
      const out = mapJsonlToOtlp({ entries });
      const resAttrs = attrMap(out.body.resourceSpans![0].resource!.attributes!);
      expect(resAttrs["arth.experiment"]).toBeUndefined();
      // project.name still flows because it's a separate fallback
      expect(resAttrs["project.name"]).toBe("acme-app");
    } finally {
      if (prev === undefined) delete process.env.ARTH_AUTO_EXPERIMENT_DISABLED;
      else process.env.ARTH_AUTO_EXPERIMENT_DISABLED = prev;
    }
  });

  it("uses sessionId from JSON content even if a different value is passed in", () => {
    // Subagent JSONLs have filename agent-<hash>.jsonl but their JSON `sessionId`
    // is the PARENT session UUID. The watcher's tickFile passes the parent UUID
    // (read from JSON) here. We confirm the mapper honors the JSON-derived id.
    const entries: JsonlEntry[] = [
      {
        type: "assistant",
        sessionId: "parent-uuid-from-json",
        uuid: "u-1",
        cwd: "/home/me/code/acme-app",
        timestamp: "2026-05-16T20:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-7",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [],
        },
      } as JsonlEntry,
    ];
    const out = mapJsonlToOtlp({ entries });
    expect(out.sessionId).toBe("parent-uuid-from-json");
  });

  // ─── Cost correctness: no Sonnet fallback for non-Claude models ──────────────
  describe("turn cost by model", () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const turn = (model: string | undefined, u: Record<string, unknown> = usage): JsonlEntry =>
      ({
        type: "assistant", sessionId: "s-cost", uuid: `u-${model ?? "none"}`, parentUuid: null,
        timestamp: "2026-11-29T20:00:00.000Z",
        message: { role: "assistant", ...(model ? { model } : {}), usage: u, content: [{ type: "text", text: "x" }] },
      }) as JsonlEntry;
    const attrsOf = (e: JsonlEntry): Record<string, unknown> =>
      attrMap(mapJsonlToOtlp({ entries: [e] }).body.resourceSpans![0].scopeSpans![0].spans![0].attributes!);

    it("Claude is priced by EXACT id from the rate card (not the retired MODEL_COSTS tiers)", () => {
      const a = attrsOf(turn("claude-sonnet-4-6"));
      expect(a["cost.usd"]).toBeCloseTo(3 + 15, 6);
      expect(a["cost.status"]).toBeUndefined();
      // Opus 4.8 is $5/$25 (was $15/$75 via the "opus" tier => 90).
      expect(computeTurnCost("claude-opus-4-8", usage)).toEqual({ usd: 30, status: "priced" });
      expect(computeTurnCost("claude-opus-5-5", usage)).toEqual({ usd: 24, status: "priced" });
      expect(computeTurnCost("claude-sonnet-5-5", usage)).toEqual({ usd: 12, status: "priced" });
      expect(computeTurnCost("claude-haiku-5-5", { input_tokens: 50_000, output_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }))
        .toEqual({ usd: (50_000 * 0.1 + 1_000 * 0.5) / 1_000_000, status: "priced" });
      // Dated snapshot id from the official model status table.
      expect(computeTurnCost("claude-sonnet-4-5-20250929", usage)).toEqual({ usd: 18, status: "priced" });
    });

    it("a Claude-looking id that is not on the pricing page is unpriced, not a tier guess", () => {
      expect(computeTurnCost("claude-sonnet-4-7", usage)).toEqual({ usd: null, status: "unpriced" });
      expect(computeTurnCost("sonnet", usage)).toEqual({ usd: null, status: "unpriced" });
    });

    it("1h cache writes and fast mode use their own published rates", () => {
      const u = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 } };
      expect(computeTurnCost("claude-opus-5-5", u)).toEqual({ usd: 8, status: "priced" });
      expect(computeTurnCost("claude-opus-5-5", { ...usage, speed: "fast" })).toEqual({ usd: 48, status: "priced" });
    });

    it("<synthetic> zero-token turns are a measured $0, not unpriced", () => {
      const z = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      expect(computeTurnCost("<synthetic>", z)).toEqual({ usd: 0, status: "priced" });
    });

    it("an unknown non-Claude model is UNPRICED: no cost.usd, cost.status=unpriced (was priced as Sonnet)", () => {
      for (const m of ["gpt-4o", "qwen/qwen3-8b", "llama3:8b", "some-proxy-model"]) {
        const a = attrsOf(turn(m));
        expect(a["cost.usd"], m).toBeUndefined();
        expect(a["cost.status"], m).toBe("unpriced");
        expect(computeTurnCost(m, usage)).toEqual({ usd: null, status: "unpriced" });
      }
    });

    it("a missing model with usage is unpriced, not Sonnet", () => {
      const a = attrsOf(turn(undefined));
      expect(a["cost.usd"]).toBeUndefined();
      expect(a["cost.status"]).toBe("unpriced");
    });

    it("a registered local model (rate card, cited local hosting) is $0 with cost.status=local0", () => {
      const a = attrsOf(turn("qwen3.8-27b"));
      expect(a["cost.usd"]).toBe(0);
      expect(a["cost.status"]).toBe("local0");
      // Name alone does not prove local: an unregistered qwen variant stays unpriced.
      expect(computeTurnCost("qwen3.8-27b-custom", usage)).toEqual({ usd: null, status: "unpriced" });
    });

    it("a registered non-Claude provider model is priced from its OWN rates (Fireworks)", () => {
      const a = attrsOf(turn("accounts/fireworks/models/glm-5p2"));
      expect(a["cost.usd"]).toBeCloseTo(1.4 + 4.4, 6); // $1.40 in + $4.40 out per 1M
      expect(a["cost.status"]).toBeUndefined();
    });

    it("a registered Claude id without an opus/sonnet/haiku tier (fable) uses its rate card entry, not Sonnet", () => {
      expect(computeTurnCost("claude-fable-5-2", usage)).toEqual({ usd: 8 + 40, status: "priced" });
    });

    it("a registered model whose card cannot price the usage (unpublished cache-write rate) is unpriced, not 0", () => {
      const u = { ...usage, cache_creation_input_tokens: 1000 };
      expect(computeTurnCost("accounts/fireworks/models/glm-5p2", u)).toEqual({ usd: null, status: "unpriced" });
    });

    it("no usage record stays $0 priced (unchanged)", () => {
      expect(computeTurnCost("gpt-4o", undefined)).toEqual({ usd: 0, status: "priced" });
    });
  });
});
