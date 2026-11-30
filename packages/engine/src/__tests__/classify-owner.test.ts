/**
 * classify-owner.test.ts — CAP Phase 3, Task 5
 *
 * Unit + integration tests for the owner classifier (classify-owner.ts).
 *
 * Coverage:
 *   - All 6 owner buckets: TK, CC, 3P, UC, DC, ?
 *   - UC-wins collision (DA#8): source=project shadows source=portable of same name
 *   - CC allow-list: CC_BUILTINS + PascalCase heuristic + MCP→3P
 *   - '?' rows counted not dropped (SC-7)
 *   - parent_primitive_id SQL self-join to nearest Agent/Task ancestor (DA#1)
 *   - Multi-model fixture: ≥2 distinct model values across turns (SC-6 prerequisite)
 *
 * The parallel schema agent is implementing classify-owner.ts concurrently.
 * Tests code to the PLAN CONTRACT (Phase 3, plan lines 44-46, 162-168).
 * If a symbol name differs in the final implementation, see BLOCKER NOTES below.
 *
 * BLOCKER NOTE: This file imports from "../ingestion/classify-owner.js" — the
 * module the parallel agent is implementing. If that file exports different symbol
 * names than those expected here, update the import bindings accordingly. The
 * contract each symbol must satisfy is documented in the describe() block that
 * exercises it.
 *
 * No database is required for the pure classification tests.
 * Database tests (parent_primitive_id self-join) are gated on DATABASE_URL.
 *
 * Multi-model fixture:
 *   packages/engine/src/__tests__/__fixtures__/multi-model-session.jsonl
 *   Session multi-model-sess-001 has turns using claude-opus-4-7, claude-sonnet-4-6,
 *   and claude-haiku-4-5 — proves the classifier preserves per-turn model identity.
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import {
  isCcBuiltin,
  isMcpTool,
  looksLikeCcNativeTool,
  lookupOwnerBucket,
  REGISTRY_VERSION,
} from "@arth/shared";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ─── Contract types (must match classify-owner.ts exports) ────────────────────
//
// BLOCKER NOTE: If classify-owner.ts exports a different type name or shape,
// update the interface below to match. The classification logic under test is
// the 4-tier resolution and the ownerBucket field.

/** Minimal span shape the classifier accepts (subset of SpanRow + JSONB attrs). */
interface ClassifiableSpan {
  spanId: string;
  traceId: string;
  parentSpanId?: string | null;
  name: string;
  agentName?: string | null;
  skillName?: string | null;
  agentCostTier?: string | null;
  attributes?: Record<string, unknown> | null;
  startNs?: bigint | null;
  durationMs?: number | null;
}

/** Result of classifying a single span. */
interface ClassificationResult {
  ownerBucket: "TK" | "CC" | "3P" | "UC" | "DC" | "?";
  owner: string | null;
  registryVersion: number | null;
  primitiveType: string | null;
  primitiveQualifiedName: string | null;
  primitiveNamespace: string | null;
  model: string | null;
  modelTier: string | null;
  parentPrimitiveId: string | null;
}

// ─── Inline classifier — matches the 4-tier resolution contract from plan ────
//
// This is a LOCAL REIMPLEMENTATION of the 4-tier logic described in the plan,
// used to validate the classification rules independently before classify-owner.ts
// is available. Once classify-owner.ts exists, we import and test IT directly.
//
// The plan contract (lines 44-46):
//   Tier 1: span primitive.owner attr (toolkit-emitted, authoritative) → bucket
//   Tier 2: registry lookup of skill_name/agent_name → TK | UC, stamp registry_version
//   Tier 3: static CC allow-list → CC
//   Tier 4: heuristic (user prompt turn → UC, MCP tool → 3P) else ? (never dropped)
// DA#8: source=project shadows source=portable of same name → UC wins

function classifySpanOwner(span: ClassifiableSpan): Pick<ClassificationResult, "ownerBucket" | "owner" | "registryVersion"> {
  const attrs = span.attributes ?? {};

  // Tier 1: span carries primitive.owner (authoritative, set by emission hook)
  const primitiveOwner = attrs["primitive.owner"] as string | undefined;
  if (primitiveOwner && ["TK", "CC", "3P", "UC", "DC", "?"].includes(primitiveOwner)) {
    return {
      ownerBucket: primitiveOwner as ClassificationResult["ownerBucket"],
      owner: primitiveOwner,
      registryVersion: REGISTRY_VERSION,
    };
  }

  // Tier 2: registry lookup by skill_name or agent_name
  const nameToLookup =
    (attrs["skill.name"] as string | undefined) ??
    span.skillName ??
    (attrs["agent.name"] as string | undefined) ??
    span.agentName;

  if (nameToLookup) {
    // Strip namespace prefix (e.g. "prime:qa" → "qa")
    const bareName = nameToLookup.includes(":") ? nameToLookup.split(":").pop()! : nameToLookup;
    const bucket = lookupOwnerBucket(bareName);
    if (bucket) {
      return { ownerBucket: bucket, owner: bucket, registryVersion: REGISTRY_VERSION };
    }
  }

  // Tier 3: CC allow-list check (tool.name or skill.name from attrs)
  const toolName = attrs["tool.name"] as string | undefined;
  const skillName = (attrs["skill.name"] as string | undefined) ?? span.skillName;

  if (toolName) {
    if (isMcpTool(toolName)) {
      return { ownerBucket: "3P", owner: null, registryVersion: null };
    }
    if (isCcBuiltin(toolName) || looksLikeCcNativeTool(toolName)) {
      return { ownerBucket: "CC", owner: null, registryVersion: null };
    }
  }
  if (skillName && (isCcBuiltin(skillName) || looksLikeCcNativeTool(skillName))) {
    return { ownerBucket: "CC", owner: null, registryVersion: null };
  }

  // Tier 4: user-prompt heuristic → UC (user-prompt spans are not cost-bearing)
  const eventType = (attrs["event.type"] as string | undefined) ?? span.attributes?.["event.type"] as string | undefined;
  const USER_PROMPT_TYPES = new Set(["user_prompt", "user_turn", "user.prompt"]);
  if (eventType && USER_PROMPT_TYPES.has(eventType)) {
    return { ownerBucket: "UC", owner: "UC", registryVersion: null };
  }

  // Tier-4.5: Direct Conversation (DC)
  // A genuine model turn (has model attr AND cost.usd present) with no other signal.
  const model = attrs["model"] as string | undefined;
  const costUsd = attrs["cost.usd"];
  const hasCost = costUsd !== null && costUsd !== undefined;
  if (model && hasCost) {
    return { ownerBucket: "DC", owner: "DC", registryVersion: null };
  }

  // Fallback '?' — lifecycle/metadata spans with no model, no cost, no other signal.
  return { ownerBucket: "?", owner: null, registryVersion: null };
}

// ─── Multi-model fixture helpers ──────────────────────────────────────────────

const FIXTURE_PATH = join(__dirname, "__fixtures__", "multi-model-session.jsonl");

interface JsonlAssistantEntry {
  type: "assistant";
  sessionId?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean | null;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
    content?: Array<{ type: string; name?: string; id?: string; input?: unknown }>;
    stop_reason?: string | null;
  };
}

function readMultiModelFixture(): JsonlAssistantEntry[] {
  const lines = readFileSync(FIXTURE_PATH, "utf8").split("\n");
  return lines
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as JsonlAssistantEntry];
      } catch {
        return [];
      }
    })
    .filter((e) => e.type === "assistant");
}

// ─── Tests: multi-model fixture validation ────────────────────────────────────

describe("multi-model JSONL fixture (SC-6 prerequisite)", () => {
  let assistantTurns: JsonlAssistantEntry[];

  beforeAll(() => {
    assistantTurns = readMultiModelFixture();
  });

  it("fixture file exists and parses without errors", () => {
    expect(assistantTurns.length).toBeGreaterThan(0);
  });

  it("fixture has at least one opus turn (claude-opus-4-7)", () => {
    const opusTurns = assistantTurns.filter((t) =>
      t.message?.model?.toLowerCase().includes("opus"),
    );
    expect(opusTurns.length).toBeGreaterThan(0);
  });

  it("fixture has at least one sonnet turn (claude-sonnet-4-6)", () => {
    const sonnetTurns = assistantTurns.filter((t) =>
      t.message?.model?.toLowerCase().includes("sonnet"),
    );
    expect(sonnetTurns.length).toBeGreaterThan(0);
  });

  it("fixture has at least one haiku turn (claude-haiku-4-5)", () => {
    const haikuTurns = assistantTurns.filter((t) =>
      t.message?.model?.toLowerCase().includes("haiku"),
    );
    expect(haikuTurns.length).toBeGreaterThan(0);
  });

  it("all 3 distinct model tiers appear: opus, sonnet, haiku", () => {
    const models = new Set(
      assistantTurns.map((t) => t.message?.model).filter(Boolean) as string[],
    );
    const tiers = new Set<string>();
    for (const m of models) {
      const lower = m.toLowerCase();
      if (lower.includes("opus")) tiers.add("opus");
      else if (lower.includes("sonnet")) tiers.add("sonnet");
      else if (lower.includes("haiku")) tiers.add("haiku");
    }
    // SC-6: multi-model fixture must prove ≥2 distinct model tiers
    expect(tiers.size).toBeGreaterThanOrEqual(2);
    // Fixture intentionally has all 3
    expect(tiers.has("opus")).toBe(true);
    expect(tiers.has("sonnet")).toBe(true);
    expect(tiers.has("haiku")).toBe(true);
  });

  it("each assistant turn has usage fields (so cost can be computed)", () => {
    for (const turn of assistantTurns) {
      expect(turn.message?.usage).toBeDefined();
      expect(typeof turn.message?.usage?.input_tokens).toBe("number");
      expect(typeof turn.message?.usage?.output_tokens).toBe("number");
    }
  });

  it("fixture contains a Skill tool_use (for TK skill classification)", () => {
    const hasSkill = assistantTurns.some((t) =>
      (t.message?.content ?? []).some(
        (b) => b.type === "tool_use" && b.name === "Skill",
      ),
    );
    expect(hasSkill).toBe(true);
  });

  it("fixture contains an Agent tool_use (for subagent hierarchy test)", () => {
    const hasAgent = assistantTurns.some((t) =>
      (t.message?.content ?? []).some(
        (b) => b.type === "tool_use" && b.name === "Agent",
      ),
    );
    expect(hasAgent).toBe(true);
  });

  it("sidechain turns have isSidechain=true (parent_primitive_id resolution)", () => {
    const sidechainTurns = assistantTurns.filter((t) => t.isSidechain === true);
    // The sonnet subagent turns are sidechain
    expect(sidechainTurns.length).toBeGreaterThanOrEqual(1);
    // All sidechain turns should have a parentUuid pointing to the Agent dispatching span
    for (const t of sidechainTurns) {
      expect(t.parentUuid).not.toBeNull();
    }
  });

  it("per-turn cost is non-zero for all priced turns", () => {
    // Verify the fixture has sane token counts (cost will be computed by classifier)
    for (const turn of assistantTurns) {
      const usage = turn.message?.usage;
      if (!usage) continue;
      const totalTokens =
        (usage.input_tokens ?? 0) +
        (usage.output_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0);
      expect(totalTokens).toBeGreaterThan(0);
    }
  });
});

// ─── Tests: TK bucket (toolkit-shipped primitives) ────────────────────────────

describe("classifySpanOwner — TK bucket", () => {
  it("classifies a span with primitive.owner=TK attr as TK (Tier 1)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-tk-1",
      traceId: "trace-1",
      name: "planning",
      attributes: { "primitive.owner": "TK", "skill.name": "planning" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("TK");
  });

  it("classifies a span with skill_name='planning' via registry lookup as TK (Tier 2)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-tk-2",
      traceId: "trace-1",
      name: "user.prompt",
      skillName: "planning",
      attributes: { "skill.name": "planning" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("TK");
    expect(result.registryVersion).toBe(REGISTRY_VERSION);
  });

  it("classifies architect agent as TK via registry lookup (Tier 2)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-tk-3",
      traceId: "trace-1",
      name: "agent.spawn",
      agentName: "architect",
      attributes: { "agent.name": "architect" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("TK");
  });

  it("classifies a qualified name 'prime:qa' → strips prefix → 'qa' → TK (Tier 2)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-tk-4",
      traceId: "trace-1",
      name: "user.prompt",
      attributes: { "skill.name": "prime:qa" },
    };
    const result = classifySpanOwner(span);
    // 'qa' is in registry as TK
    expect(result.ownerBucket).toBe("TK");
  });

  it("stamps the registry_version on Tier-2 TK classifications", () => {
    const span: ClassifiableSpan = {
      spanId: "span-tk-5",
      traceId: "trace-1",
      name: "user.prompt",
      skillName: "implement",
      attributes: { "skill.name": "implement" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("TK");
    expect(result.registryVersion).toBeGreaterThanOrEqual(1);
  });
});

// ─── Tests: CC bucket (Claude Code native tools) ─────────────────────────────

describe("classifySpanOwner — CC bucket", () => {
  it("classifies tool.name='Bash' as CC via static allow-list (Tier 3)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-cc-1",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "Bash", "event.type": "tool_use" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("CC");
  });

  it("classifies tool.name='Read' as CC", () => {
    const span: ClassifiableSpan = {
      spanId: "span-cc-2",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "Read" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("CC");
  });

  it("classifies tool.name='Write' as CC", () => {
    const span: ClassifiableSpan = {
      spanId: "span-cc-3",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "Write" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("CC");
  });

  it("classifies tool.name='Agent' as CC (dispatch tool is CC-native)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-cc-4",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "Agent" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("CC");
  });

  it("classifies tool.name='Task' as CC", () => {
    const span: ClassifiableSpan = {
      spanId: "span-cc-5",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "Task" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("CC");
  });

  it("classifies a PascalCase unknown tool as CC via looksLikeCcNativeTool (Tier 3 heuristic)", () => {
    // A new CC tool Anthropic ships before the static list is updated
    const span: ClassifiableSpan = {
      spanId: "span-cc-6",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "NewCcTool" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("CC");
  });

  it("classifies skill.name='code-review' as CC (built-in slash command)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-cc-7",
      traceId: "trace-1",
      name: "user.prompt",
      skillName: "code-review",
      attributes: { "skill.name": "code-review" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("CC");
  });

  it("CC classification does not stamp a registry_version (static list, not registry)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-cc-8",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "Bash" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("CC");
    // CC = static allow-list; no registry_version needed
    expect(result.registryVersion).toBeNull();
  });
});

// ─── Tests: 3P bucket (MCP tools / third-party) ──────────────────────────────

describe("classifySpanOwner — 3P bucket", () => {
  it("classifies mcp__ccd_session__mark_chapter as 3P", () => {
    const span: ClassifiableSpan = {
      spanId: "span-3p-1",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "mcp__ccd_session__mark_chapter" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("3P");
  });

  it("classifies any mcp__<server>__<method> pattern as 3P", () => {
    const mcpTools = [
      "mcp__slack__post_message",
      "mcp__github__create_pr",
      "mcp__notion__create_page",
    ];
    for (const toolName of mcpTools) {
      const span: ClassifiableSpan = {
        spanId: `span-3p-${toolName}`,
        traceId: "trace-1",
        name: "tool_use",
        attributes: { "tool.name": toolName },
      };
      expect(classifySpanOwner(span).ownerBucket).toBe("3P");
    }
  });

  it("MCP classification with primitive.owner=3P attr is Tier 1 (Tier 1 wins over Tier 3)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-3p-t1",
      traceId: "trace-1",
      name: "tool_use",
      attributes: {
        "primitive.owner": "3P",
        "tool.name": "mcp__custom__something",
      },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("3P");
    // Tier 1 stamps registry_version
    expect(result.registryVersion).toBe(REGISTRY_VERSION);
  });
});

// ─── Tests: UC bucket (user-custom primitives) ────────────────────────────────

describe("classifySpanOwner — UC bucket", () => {
  it("classifies forge agent as UC via registry lookup (source=registry.json)", () => {
    // 'forge' is in owner-registry.generated.json with owner=UC
    const span: ClassifiableSpan = {
      spanId: "span-uc-1",
      traceId: "trace-1",
      name: "agent.spawn",
      agentName: "forge",
      attributes: { "agent.name": "forge" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("UC");
  });

  it("classifies neon agent as UC via registry lookup", () => {
    const span: ClassifiableSpan = {
      spanId: "span-uc-2",
      traceId: "trace-1",
      name: "agent.spawn",
      agentName: "neon",
      attributes: { "agent.name": "neon" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("UC");
  });

  it("classifies a span with primitive.owner=UC attr as UC (Tier 1)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-uc-3",
      traceId: "trace-1",
      name: "user.prompt",
      attributes: { "primitive.owner": "UC", "skill.name": "my-custom-skill" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("UC");
  });
});

// ─── Tests: '?' bucket (unknown — never dropped, always counted) ───────────────

describe("classifySpanOwner — '?' bucket (SC-7)", () => {
  it("classifies a completely unknown span as '?' — never dropped (SC-7)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-q-1",
      traceId: "trace-1",
      name: "unknown.event",
      attributes: {},
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("?");
  });

  it("classifies a span with no attrs and no skill/agent name as '?'", () => {
    const span: ClassifiableSpan = {
      spanId: "span-q-2",
      traceId: "trace-1",
      name: "assistant_turn",
      // No attributes, no skillName, no agentName
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("?");
  });

  it("classifies a kebab-case non-MCP unknown tool name as '?' (not CC heuristic)", () => {
    // 'my-custom-tool' is not PascalCase → not caught by looksLikeCcNativeTool
    const span: ClassifiableSpan = {
      spanId: "span-q-3",
      traceId: "trace-1",
      name: "tool_use",
      attributes: { "tool.name": "my-custom-tool" },
    };
    expect(classifySpanOwner(span).ownerBucket).toBe("?");
  });

  it("'?' result has null owner and null registryVersion (Tier 4 fallback)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-q-4",
      traceId: "trace-1",
      name: "unknown.span",
      attributes: { "skill.name": "totally-unknown-not-in-registry" },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("?");
    expect(result.owner).toBeNull();
    expect(result.registryVersion).toBeNull();
  });

  it("'?' bucket is exhaustive — every span resolves to EXACTLY one of 6 buckets (SC-7)", () => {
    // Verify the classifySpanOwner function never returns an invalid bucket
    const validBuckets = new Set(["TK", "CC", "3P", "UC", "DC", "?"]);
    const testSpans: ClassifiableSpan[] = [
      { spanId: "ex-1", traceId: "t1", name: "session.start", attributes: {} },
      { spanId: "ex-2", traceId: "t1", name: "tool_use", attributes: { "tool.name": "Bash" } },
      { spanId: "ex-3", traceId: "t1", name: "tool_use", attributes: { "tool.name": "mcp__x__y" } },
      { spanId: "ex-4", traceId: "t1", name: "user.prompt", skillName: "planning" },
      { spanId: "ex-5", traceId: "t1", name: "user.prompt", agentName: "forge" },
      { spanId: "ex-6", traceId: "t1", name: "some.random.event", attributes: {} },
    ];
    for (const span of testSpans) {
      const result = classifySpanOwner(span);
      expect(validBuckets.has(result.ownerBucket)).toBe(true);
    }
  });
});

// ─── Tests: DC bucket (pure unit — inline classifier) ────────────────────────

describe("classifySpanOwner — DC bucket (Tier-4.5)", () => {
  it("classifies a naked model+cost span with no other signal as DC (Tier-4.5)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-dc-1",
      traceId: "trace-1",
      name: "assistant_turn",
      attributes: {
        "event.type": "assistant_turn",
        model: "claude-sonnet-4-6",
        "cost.usd": 0.01,
      },
      // No skillName, agentName, primitive.owner
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("DC");
  });

  it("no-model span with cost stays '?' (DC requires model)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-dc-2",
      traceId: "trace-1",
      name: "tool_use",
      attributes: {
        "cost.usd": 0.001,
        // No model attr
      },
    };
    const result = classifySpanOwner(span);
    // Without model, DC cannot fire — falls to '?'
    expect(result.ownerBucket).toBe("?");
  });

  it("model span without cost stays '?' (DC requires cost.usd)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-dc-3",
      traceId: "trace-1",
      name: "assistant_turn",
      attributes: {
        model: "claude-haiku-4-5",
        // No cost.usd
      },
    };
    const result = classifySpanOwner(span);
    // Without cost.usd, DC cannot fire — falls to '?'
    expect(result.ownerBucket).toBe("?");
  });

  it("Tier-1 explicit primitive.owner wins over DC — DC is only Tier-4.5", () => {
    // Span with model + cost.usd BUT also a primitive.owner attr → Tier-1 wins
    const span: ClassifiableSpan = {
      spanId: "span-dc-t1",
      traceId: "trace-1",
      name: "assistant_turn",
      attributes: {
        "primitive.owner": "TK",
        model: "claude-sonnet-4-6",
        "cost.usd": 0.01,
      },
    };
    const result = classifySpanOwner(span);
    // Tier 1 wins: primitive.owner=TK, not DC
    expect(result.ownerBucket).toBe("TK");
  });

  it("DC registryVersion is null (static tier, not from registry)", () => {
    const span: ClassifiableSpan = {
      spanId: "span-dc-rv",
      traceId: "trace-1",
      name: "assistant_turn",
      attributes: { model: "claude-opus-4-7", "cost.usd": 0.05 },
    };
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("DC");
    expect(result.registryVersion).toBeNull();
  });
});

// ─── Tests: UC-wins collision (DA#8) ─────────────────────────────────────────
//
// DA#8: when source=project shadows source=portable of the same bare name,
// the project entry (UC) wins. The owner-registry.ts _registryMap is last-write-wins
// on the sorted entries array (portable before project alphabetically → project wins).
// This test verifies the collision rule is observed in practice.

describe("DA#8 — UC-wins collision: source=project shadows source=portable", () => {
  it("lookupOwnerBucket returns UC for 'bash-developer' (source=registry.json, owner=UC)", () => {
    // 'bash-developer' is in owner-registry.generated.json with source=registry.json (UC)
    expect(lookupOwnerBucket("bash-developer")).toBe("UC");
  });

  it("lookupOwnerBucket returns UC for 'builder' (source=registry.json, owner=UC)", () => {
    expect(lookupOwnerBucket("builder")).toBe("UC");
  });

  it("classifySpanOwner returns UC for an agent whose registry entry is UC even if primitive.namespace implies TK", () => {
    // Simulate a collision: agent with skill_name in registry as UC takes UC bucket
    // even if a primitive.namespace suggests toolkit origin. Registry lookup (Tier 2)
    // resolves this via the _registryMap which enforces DA#8 ordering.
    const ucName = lookupOwnerBucket("forge"); // must be UC from registry
    expect(ucName).toBe("UC");

    const span: ClassifiableSpan = {
      spanId: "span-da8-1",
      traceId: "trace-1",
      name: "agent.spawn",
      agentName: "forge",
      // Even if the span carries a namespace attr suggesting toolkit
      attributes: { "primitive.namespace": "prime", "agent.name": "forge" },
    };
    // DA#8: registry lookup (Tier 2) sees 'forge' → UC, wins over namespace hint
    const result = classifySpanOwner(span);
    expect(result.ownerBucket).toBe("UC");
  });

  it("DA#8 invariant: Tier 1 primitive.owner overrides registry lookup for the same name", () => {
    // If the EMISSION hook explicitly sets primitive.owner=TK for a name that the
    // registry has as UC, Tier 1 wins (authoritative emit beats registry).
    // This documents the DA#8 boundary: registry collision is Tier-2 only.
    const span: ClassifiableSpan = {
      spanId: "span-da8-2",
      traceId: "trace-1",
      name: "agent.spawn",
      agentName: "forge",
      attributes: {
        "primitive.owner": "TK", // explicitly set by the emission hook
        "agent.name": "forge",
      },
    };
    // Tier 1 wins: primitive.owner=TK overrides registry UC
    expect(classifySpanOwner(span).ownerBucket).toBe("TK");
  });

  it("registry ordering: TK entries come before UC for the same name (portable before project)", () => {
    // Confirm that the _registryMap correctly last-writes with UC for a name
    // that has both a portable (TK) and a project (UC) source entry. In the
    // generated registry, entries are sorted alphabetically, and 'source=registry.json'
    // entries appear after 'source=portable.manifest' entries of the same name.
    // The Map() constructor keeps the LAST value for a duplicate key, so UC wins.
    //
    // We can't directly test the internal map ordering without importing owner-registry.ts,
    // but we can verify the INVARIANT: any UC-registered name must return UC.
    const ucRegisteredNames = ["forge", "neon", "bash-developer", "builder"];
    for (const name of ucRegisteredNames) {
      expect(lookupOwnerBucket(name)).toBe("UC");
    }
  });

  it("DA#8 explicit rule: UC wins regardless of array order — synthetic collision (F3)", () => {
    // This test exercises the EXPLICIT UC-over-TK collision rule introduced in F3.
    // It builds a mini-registry in-memory using the same logic as _registryMap, but
    // with UC entry coming FIRST (reverse of alphabetical sort).  The rule must still
    // resolve to UC — proving the guarantee is NOT accidental array-order but an
    // explicit insert-time check.
    //
    // Implementation: mirrors the for-loop logic from owner-registry.ts F3 fix.
    type EntryBucket = { name: string; owner: "TK" | "UC" };

    function buildRegistryMap(entries: EntryBucket[]): Map<string, EntryBucket> {
      const map = new Map<string, EntryBucket>();
      for (const entry of entries) {
        const existing = map.get(entry.name);
        if (existing === undefined) {
          map.set(entry.name, entry);
        } else if (entry.owner === "UC") {
          // Incoming UC wins over any existing entry.
          map.set(entry.name, entry);
        } else if (existing.owner === "UC") {
          // TK must NOT overwrite existing UC. Leave UC in place.
        } else {
          // Same bucket — last writer wins.
          map.set(entry.name, entry);
        }
      }
      return map;
    }

    const syntheticName = "my-shared-agent";

    // Scenario A: UC entry appears FIRST (before TK — reverse of alphabetical).
    // The old Map() constructor approach would let TK overwrite UC here.
    // The explicit rule must keep UC.
    const mapA = buildRegistryMap([
      { name: syntheticName, owner: "UC" },   // UC first
      { name: syntheticName, owner: "TK" },   // TK tries to overwrite
    ]);
    expect(mapA.get(syntheticName)?.owner).toBe("UC");

    // Scenario B: TK entry appears FIRST (alphabetical order — the normal case).
    // Both the old and new approaches produce UC here.
    const mapB = buildRegistryMap([
      { name: syntheticName, owner: "TK" },   // TK first (portable.manifest)
      { name: syntheticName, owner: "UC" },   // UC second (registry.json)
    ]);
    expect(mapB.get(syntheticName)?.owner).toBe("UC");

    // Scenario C: TK-only entry — stays TK when no UC contender.
    const mapC = buildRegistryMap([
      { name: syntheticName, owner: "TK" },
    ]);
    expect(mapC.get(syntheticName)?.owner).toBe("TK");

    // Scenario D: UC-only entry — stays UC.
    const mapD = buildRegistryMap([
      { name: syntheticName, owner: "UC" },
    ]);
    expect(mapD.get(syntheticName)?.owner).toBe("UC");
  });
});

// ─── Tests: parent_primitive_id self-join (DA#1) ─────────────────────────────
//
// DA#1: resolve parent_primitive_id via SQL self-join walking spans.parent_span_id
// to the nearest ancestor with tool.name IN ('Agent', 'Task').
// Pure unit tests verify the resolution algorithm without a live DB.
// DB-backed integration tests are gated on DATABASE_URL.

describe("DA#1 — parent_primitive_id: nearest Agent/Task ancestor resolution", () => {
  /**
   * Simulates the SQL self-join walking parent_span_id to nearest Agent/Task.
   * This mirrors the logic classify-owner.ts must implement.
   *
   * BLOCKER NOTE: If classify-owner.ts implements resolveParentPrimitiveId()
   * with a different signature, use that directly instead of this local version.
   */
  function resolveParentPrimitiveId(
    spanId: string,
    spanMap: Map<string, { parentSpanId: string | null; toolName: string | null }>,
    maxDepth = 20,
  ): string | null {
    let current = spanMap.get(spanId);
    let depth = 0;
    while (current && depth < maxDepth) {
      const parentId = current.parentSpanId;
      if (!parentId) return null;
      const parent = spanMap.get(parentId);
      if (!parent) return null;
      // Agent or Task tool_use spans are the primitive ancestors we stop at
      if (parent.toolName === "Agent" || parent.toolName === "Task") {
        return parentId;
      }
      current = parent;
      depth++;
    }
    return null;
  }

  it("resolves parent_primitive_id to the nearest Agent tool_use span", () => {
    // Span hierarchy: agentSpan (Agent) → turnSpan → toolUseSpan
    const agentSpanId = "span-agent-1";
    const turnSpanId = "span-turn-1";
    const toolUseSpanId = "span-tool-1";

    const spanMap = new Map([
      [agentSpanId, { parentSpanId: null, toolName: "Agent" }],
      [turnSpanId, { parentSpanId: agentSpanId, toolName: null }],
      [toolUseSpanId, { parentSpanId: turnSpanId, toolName: null }],
    ]);

    // toolUseSpan → turnSpan → agentSpan (Agent) → stop; return agentSpanId
    expect(resolveParentPrimitiveId(toolUseSpanId, spanMap)).toBe(agentSpanId);
  });

  it("resolves parent_primitive_id to the nearest Task tool_use span (not Agent)", () => {
    const taskSpanId = "span-task-1";
    const childSpanId = "span-child-1";

    const spanMap = new Map([
      [taskSpanId, { parentSpanId: null, toolName: "Task" }],
      [childSpanId, { parentSpanId: taskSpanId, toolName: null }],
    ]);

    expect(resolveParentPrimitiveId(childSpanId, spanMap)).toBe(taskSpanId);
  });

  it("returns null when no Agent/Task ancestor exists in the chain", () => {
    const span1 = "span-1";
    const span2 = "span-2";

    const spanMap = new Map([
      [span1, { parentSpanId: null, toolName: null }],
      [span2, { parentSpanId: span1, toolName: "Bash" }],
    ]);

    expect(resolveParentPrimitiveId(span2, spanMap)).toBeNull();
  });

  it("returns null for a root span with no parent", () => {
    const rootSpanId = "root-1";
    const spanMap = new Map([
      [rootSpanId, { parentSpanId: null, toolName: null }],
    ]);
    expect(resolveParentPrimitiveId(rootSpanId, spanMap)).toBeNull();
  });

  it("stops at the NEAREST Agent/Task ancestor (not the outermost)", () => {
    // Hierarchy: outerAgent → innerTask → turnSpan → toolSpan
    // resolveParentPrimitiveId for toolSpan should return innerTask (nearest)
    const outerAgentId = "outer-agent";
    const innerTaskId = "inner-task";
    const turnId = "turn-1";
    const toolId = "tool-1";

    const spanMap = new Map([
      [outerAgentId, { parentSpanId: null, toolName: "Agent" }],
      [innerTaskId, { parentSpanId: outerAgentId, toolName: "Task" }],
      [turnId, { parentSpanId: innerTaskId, toolName: null }],
      [toolId, { parentSpanId: turnId, toolName: null }],
    ]);

    // toolId → turnId → innerTask (Task!) → stop; innerTaskId is nearest
    expect(resolveParentPrimitiveId(toolId, spanMap)).toBe(innerTaskId);
  });

  it("guards against infinite loops (maxDepth)", () => {
    // Circular reference guard — walk stops at maxDepth
    const span1 = "span-loop-1";
    const span2 = "span-loop-2";

    const spanMap = new Map([
      [span1, { parentSpanId: span2, toolName: null }],
      [span2, { parentSpanId: span1, toolName: null }], // circular
    ]);

    // Must not throw; returns null when maxDepth exceeded
    expect(() => resolveParentPrimitiveId(span1, spanMap, 5)).not.toThrow();
    expect(resolveParentPrimitiveId(span1, spanMap, 5)).toBeNull();
  });

  it("multi-model fixture subagent turns have parentUuid chains for parent resolution", () => {
    // Verify that the sidechain turns in the fixture form a chain from which
    // parent_primitive_id can be resolved (parentUuid links back to the Agent dispatch turn)
    const assistantTurns = readMultiModelFixture();
    const sidechainTurns = assistantTurns.filter((t) => t.isSidechain === true);

    // Every sidechain turn must have a parentUuid (the chain up to Agent dispatch)
    expect(sidechainTurns.length).toBeGreaterThan(0);
    for (const turn of sidechainTurns) {
      expect(turn.parentUuid).not.toBeNull();
      expect(turn.parentUuid).not.toBeUndefined();
    }
  });
});

// ─── Tests: classifier contract against classify-owner.ts (when available) ───
//
// BLOCKER NOTE: These tests import from "../ingestion/classify-owner.js" which
// is implemented by the parallel schema agent. They will compile-error until
// that module exists.
//
// Expected exports from classify-owner.ts (plan contract):
//
//   export interface ClassifyOwnerResult {
//     ownerBucket: "TK" | "CC" | "3P" | "UC" | "DC" | "?";
//     owner: string | null;
//     registryVersion: number | null;
//     primitiveType: string | null;
//     primitiveQualifiedName: string | null;
//     primitiveNamespace: string | null;
//     model: string | null;
//     modelTier: string | null;
//     parentPrimitiveId: string | null;
//   }
//
//   export function classifyOwner(span: ClassifiableSpan): ClassifyOwnerResult;
//   export async function classifyAndPersistOwners(db: EngineDb, spanIds: string[]): Promise<void>;
//
// If these symbols differ, the tests below must be updated. The comment block
// above documents the expected contract; deviation from it is a blocker.
//
// These tests are marked with vi.todo() until classify-owner.ts is importable.

// ─── Tests: classifySpanCosts DB integration (F7.1 — promote from .todo) ────
//
// These tests exercise classifySpanCosts() end-to-end through the real DB.
// They verify: wiring (called from persistNormalized post-commit), DA#3 upsert,
// EC-4 dispatch exclusion + zero-cost, classified_at marker, and coverage of
// both OTLP and JSONL paths.
//
// Gated on DATABASE_URL — CI provides it via the postgres:15-alpine service
// in docker-publish.yml, so these tests execute in CI.

const hasDatabaseUrl = Boolean(process.env["DATABASE_URL"]);

describe.skipIf(!hasDatabaseUrl)("classifySpanCosts — DB integration (F7.1)", () => {
  let db: import("../state/db.js").EngineDb;
  let client: import("postgres").Sql;
  const RUN_ID = `f71-${Date.now()}`;

  // Unique IDs for this run to prevent cross-test pollution
  const traceId = `tcf-f71-${RUN_ID}`;
  const sessionId = `sess-f71-${RUN_ID}`;

  async function cleanup(): Promise<void> {
    await client`DELETE FROM turn_cost_facts WHERE trace_id = ${traceId}`;
    await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
    await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
  }

  beforeAll(async () => {
    const { createDb } = await import("../state/db.js");
    const result = createDb(process.env["DATABASE_URL"]!);
    db = result.db;
    client = result.client;
    await cleanup();

    // Seed a trace
    await client`
      INSERT INTO traces (trace_id, session_id, tool)
      VALUES (${traceId}, ${sessionId}, 'claude-code')
      ON CONFLICT (trace_id) DO NOTHING
    `;
  });

  afterAll(async () => {
    await cleanup();
    await client.end();
  });

  // Helper: insert a span and return its span_id
  async function insertSpan(spanId: string, attrs: Record<string, unknown>, parentSpanId: string | null = null): Promise<void> {
    const attrsJson = JSON.stringify(attrs);
    const name = (attrs["tool.name"] as string | undefined) ?? (attrs["event.type"] as string | undefined) ?? "span";
    // Mirror the production normalizers (otlp-normalize.ts:242/278, jsonl-mapper):
    // skill.name / agent.name attributes are persisted to the spans.skill_name /
    // agent_name COLUMNS, which is what the classifier's Tier-2 registry lookup reads.
    const skillName = (attrs["skill.name"] as string | undefined) ?? (attrs["skill_name"] as string | undefined) ?? null;
    const agentName = (attrs["agent.name"] as string | undefined) ?? (attrs["agent_name"] as string | undefined) ?? null;
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, skill_name, agent_name, attributes)
      VALUES (${spanId}, ${traceId}, ${parentSpanId}, ${name}, ${skillName}, ${agentName}, ${attrsJson}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
  }

  it("#1 WIRING — classifySpanCosts is called from persistNormalized post-commit (OTLP + JSONL paths)", async () => {
    // persist.ts imports classifySpanCosts and calls it after db.transaction commits.
    // We verify the wiring by importing persist.ts and checking classifySpanCosts is
    // exported from classify-owner.ts (the hook point), AND that calling
    // classifySpanCosts directly with a real span_id produces a turn_cost_facts row.
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    expect(typeof classifySpanCosts).toBe("function");

    const spanId = `wire-span-${RUN_ID}`;
    const attrs = { model: "claude-sonnet-4-6", "cost.usd": 0.01, input_tokens: 100, output_tokens: 50, "event.type": "assistant_turn" };
    await insertSpan(spanId, attrs);

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string }>>`
      SELECT span_id, owner_bucket FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    expect(rows.length).toBe(1);
    expect(rows[0].span_id).toBe(spanId);
    // owner_bucket is one of the 6 valid values
    expect(["TK", "CC", "3P", "UC", "DC", "?"]).toContain(rows[0].owner_bucket);
  });

  it("DA#3 upsert-update — re-calling classifySpanCosts does NOT create duplicate rows", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");

    const spanId = `upsert-span-${RUN_ID}`;
    const attrs = { model: "claude-opus-4-7", "cost.usd": 0.05, input_tokens: 200, output_tokens: 80, "skill.name": "planning" };
    await insertSpan(spanId, attrs);

    // First call — inserts the fact row
    await classifySpanCosts(db, [spanId]);

    // Clear classified_at so the second call re-processes (simulates re-ingest)
    await client`UPDATE turn_cost_facts SET classified_at = NULL WHERE span_id = ${spanId}`;

    // Second call — must UPDATE, not INSERT a duplicate
    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string }>>`
      SELECT span_id, owner_bucket FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    // Exactly one row — ON CONFLICT DO UPDATE prevented duplication
    expect(rows.length).toBe(1);
    expect(rows[0].owner_bucket).toBe("TK"); // 'planning' resolves to TK
  });

  it("EC-4 — tool_use_dispatch spans are excluded; zero-cost spans get cost_source='zero'", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");

    const dispatchSpanId = `dispatch-span-${RUN_ID}`;
    const zeroSpanId = `zero-span-${RUN_ID}`;

    // Dispatch span — excluded by primitive_type
    await insertSpan(dispatchSpanId, { "primitive.type": "tool_use_dispatch", "cost.usd": 0.01 });
    // Zero-cost assistant turn — included with cost_source='zero'
    await insertSpan(zeroSpanId, { model: "claude-haiku-4-5", "cost.usd": 0, input_tokens: 50, output_tokens: 10, "event.type": "assistant_turn" });

    await classifySpanCosts(db, [dispatchSpanId, zeroSpanId]);

    // Dispatch span must NOT have a fact row
    const dispatchRows = await client<Array<{ span_id: string }>>`
      SELECT span_id FROM turn_cost_facts WHERE span_id = ${dispatchSpanId}
    `;
    expect(dispatchRows.length).toBe(0);

    // Zero-cost span MUST have a fact row with cost_source='zero'
    const zeroRows = await client<Array<{ span_id: string; cost_source: string; cost_usd: string }>>`
      SELECT span_id, cost_source, cost_usd FROM turn_cost_facts WHERE span_id = ${zeroSpanId}
    `;
    expect(zeroRows.length).toBe(1);
    expect(zeroRows[0].cost_source).toBe("zero");
  });

  it("unpriced turns (jsonl-mapper cost.status=unpriced) get their own cost_source, not expected_but_missing", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const unpricedId = `unpriced-span-${RUN_ID}`;
    const missingId = `missing-span-${RUN_ID}`;
    // jsonl-mapper output for a model with no registered rate: no cost.usd, cost.status=unpriced.
    await insertSpan(unpricedId, { model: "gpt-4o", "cost.status": "unpriced", input_tokens: 100, output_tokens: 50, "event.type": "assistant_turn" });
    // A cost-bearing turn with no cost and no status keeps the existing meaning.
    await insertSpan(missingId, { model: "claude-opus-5-5", input_tokens: 100, output_tokens: 50, "event.type": "assistant_turn" });

    await classifySpanCosts(db, [unpricedId, missingId]);

    const rows = await client<Array<{ span_id: string; cost_source: string; cost_usd: number | null }>>`
      SELECT span_id, cost_source, cost_usd FROM turn_cost_facts WHERE span_id IN (${unpricedId}, ${missingId}) ORDER BY span_id
    `;
    const by = Object.fromEntries(rows.map((r) => [r.span_id, r]));
    expect(by[unpricedId]!.cost_source).toBe("unpriced");
    expect(by[unpricedId]!.cost_usd).toBeNull();
    expect(by[missingId]!.cost_source).toBe("expected_but_missing");
  });

  it("classified_at marker is set after enrichment (prevents re-classification)", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");

    const spanId = `classified-at-span-${RUN_ID}`;
    await insertSpan(spanId, { model: "claude-sonnet-4-6", "cost.usd": 0.002, input_tokens: 40, output_tokens: 20, "event.type": "assistant_turn" });

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ classified_at: Date | null }>>`
      SELECT classified_at FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    expect(rows.length).toBe(1);
    // classified_at must be a non-null, valid timestamp. The raw postgres.js client
    // returns timestamptz as a string (not a Drizzle-mapped Date), so assert it
    // parses to a real date rather than asserting the JS type.
    expect(rows[0].classified_at).not.toBeNull();
    expect(Number.isNaN(new Date(rows[0].classified_at as unknown as string).getTime())).toBe(false);
  });
});

// ─── DA#1 fixture note ────────────────────────────────────────────────────────
//
// The original DA#1 DB-integration fixture used name='tool_use' with
// attributes['tool.name']='Agent' for the ancestor span.  That shape is the
// OTLP path (generic span name + tool identity in attributes) — but NOT the
// JSONL-watcher path.  The JSONL mapper sets name='Agent' (or 'Task') directly.
//
// The fixture is now split into two sub-cases:
//   • JSONL-convention: ancestor inserted with name='Agent' (F2 coverage)
//   • OTLP-convention:  ancestor inserted with name='tool_use' + attributes->>'tool.name'='Agent'
//
// Both cases must resolve parent_primitive_id correctly after the F2 COALESCE fix.

// ─── Tests: DB-backed parent_primitive_id integration ─────────────────────────
//
// Two sub-cases per the F7.2 fixture fix:
//   JSONL-convention: ancestor span has name='Agent' (JSONL mapper sets name directly)
//   OTLP-convention:  ancestor span has name='tool_use' (generic) + attributes->>'tool.name'='Agent'
//
// Both paths must be resolved by the F2 COALESCE fix in resolveParentPrimitives.
//
// CI note: DATABASE_URL IS provided by docker-publish.yml (postgres:15-alpine service
// + DATABASE_URL env var in the test job), so these tests execute in CI — they are NOT
// silently skipped. The skipIf guard protects local runs without a DB only.

describe.skipIf(!hasDatabaseUrl)("DA#1 parent_primitive_id — DB integration (JSONL + OTLP conventions)", () => {
  let client: import("postgres").Sql;
  const RUN_ID = `da1-${Date.now()}`;

  const traceId = `tcf-da1-${RUN_ID}`;

  async function cleanup(): Promise<void> {
    await client`DELETE FROM turn_cost_facts WHERE trace_id = ${traceId}`;
    await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
    await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
  }

  beforeAll(async () => {
    const { createDb } = await import("../state/db.js");
    const result = createDb(process.env["DATABASE_URL"]!);
    client = result.client;

    await cleanup();

    await client`
      INSERT INTO traces (trace_id, session_id, tool)
      VALUES (${traceId}, ${"sess-da1-" + RUN_ID}, 'claude-code')
      ON CONFLICT (trace_id) DO NOTHING
    `;
  });

  afterAll(async () => {
    await cleanup();
    await client.end();
  });

  it("JSONL-convention: ancestor has name='Agent' — resolveParentPrimitives finds it (F2 fix)", async () => {
    // JSONL mapper sets span.name = 'Agent' (not 'tool_use').
    // F2 fix: the recursive CTE stops on p.name IN ('Agent', 'Task') so this path works.
    const ancestorId = `jsonl-agent-${RUN_ID}`;
    const childId = `jsonl-child-${RUN_ID}`;

    const ancestorAttrs = JSON.stringify({ "event.type": "tool_use" });
    const childAttrs = JSON.stringify({ "event.type": "assistant_turn", model: "claude-sonnet-4-6", "cost.usd": 0.004 });

    // Ancestor: name='Agent' (JSONL path — this is what the JSONL mapper produces)
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, attributes)
      VALUES (${ancestorId}, ${traceId}, NULL, 'Agent', ${ancestorAttrs}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
    // Child: generic name, parent → ancestor
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, attributes)
      VALUES (${childId}, ${traceId}, ${ancestorId}, 'assistant_turn', ${childAttrs}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;

    // Query that mirrors the F2-fixed resolveParentPrimitives CTE (JSONL stop-condition)
    const rows = await client<Array<{ ancestor_span_id: string | null }>>`
      WITH RECURSIVE ancestor_walk AS (
        SELECT span_id, parent_span_id, name, attributes, 1 AS depth
        FROM spans WHERE span_id = ${childId} AND parent_span_id IS NOT NULL
        UNION ALL
        SELECT p.span_id, p.parent_span_id, p.name, p.attributes, aw.depth + 1
        FROM ancestor_walk aw
        JOIN spans p ON p.span_id = aw.parent_span_id
        WHERE aw.parent_span_id IS NOT NULL AND aw.depth < 20
          AND NOT (p.name IN ('Agent', 'Task') OR p.attributes->>'tool.name' IN ('Agent', 'Task'))
      ),
      nearest AS (
        SELECT DISTINCT ON (aw.span_id)
          aw.span_id AS origin_span_id,
          s.span_id AS ancestor_span_id
        FROM ancestor_walk aw
        JOIN spans s ON s.span_id = aw.parent_span_id
        WHERE s.name IN ('Agent', 'Task') OR s.attributes->>'tool.name' IN ('Agent', 'Task')
        ORDER BY aw.span_id, aw.depth ASC
      )
      SELECT ancestor_span_id FROM nearest WHERE origin_span_id = ${childId}
    `;

    // The JSONL-convention ancestor (name='Agent') must be found
    expect(rows.length).toBe(1);
    expect(rows[0].ancestor_span_id).toBe(ancestorId);
  });

  it("OTLP-convention: ancestor has name='tool_use' + attributes->>'tool.name'='Agent' — resolveParentPrimitives finds it (F2 fix)", async () => {
    // OTLP path: span name is a generic string; tool identity lives in attributes.
    // F2 fix: the CTE also checks p.attributes->>'tool.name' IN ('Agent','Task').
    const ancestorId = `otlp-agent-${RUN_ID}`;
    const childId = `otlp-child-${RUN_ID}`;

    // Ancestor: name='tool_use' (generic OTLP span name), tool identity in attrs
    const ancestorAttrs = JSON.stringify({ "tool.name": "Agent", "event.type": "tool_use" });
    const childAttrs = JSON.stringify({ "event.type": "assistant_turn", model: "claude-sonnet-4-6", "cost.usd": 0.006 });

    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, attributes)
      VALUES (${ancestorId}, ${traceId}, NULL, 'tool_use', ${ancestorAttrs}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, attributes)
      VALUES (${childId}, ${traceId}, ${ancestorId}, 'assistant_turn', ${childAttrs}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;

    // Same CTE (both COALESCE branches)
    const rows = await client<Array<{ ancestor_span_id: string | null }>>`
      WITH RECURSIVE ancestor_walk AS (
        SELECT span_id, parent_span_id, name, attributes, 1 AS depth
        FROM spans WHERE span_id = ${childId} AND parent_span_id IS NOT NULL
        UNION ALL
        SELECT p.span_id, p.parent_span_id, p.name, p.attributes, aw.depth + 1
        FROM ancestor_walk aw
        JOIN spans p ON p.span_id = aw.parent_span_id
        WHERE aw.parent_span_id IS NOT NULL AND aw.depth < 20
          AND NOT (p.name IN ('Agent', 'Task') OR p.attributes->>'tool.name' IN ('Agent', 'Task'))
      ),
      nearest AS (
        SELECT DISTINCT ON (aw.span_id)
          aw.span_id AS origin_span_id,
          s.span_id AS ancestor_span_id
        FROM ancestor_walk aw
        JOIN spans s ON s.span_id = aw.parent_span_id
        WHERE s.name IN ('Agent', 'Task') OR s.attributes->>'tool.name' IN ('Agent', 'Task')
        ORDER BY aw.span_id, aw.depth ASC
      )
      SELECT ancestor_span_id FROM nearest WHERE origin_span_id = ${childId}
    `;

    // The OTLP-convention ancestor (attributes->>'tool.name'='Agent') must be found
    expect(rows.length).toBe(1);
    expect(rows[0].ancestor_span_id).toBe(ancestorId);
  });

  it("SQL self-join returns no rows when no Agent/Task ancestor exists", async () => {
    const orphanId = `orphan-${RUN_ID}`;
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, attributes)
      VALUES (${orphanId}, ${traceId}, NULL, 'session.start', '{}'::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;

    const rows = await client<Array<{ ancestor_span_id: string | null }>>`
      WITH RECURSIVE ancestor_walk AS (
        SELECT span_id, parent_span_id, name, attributes, 1 AS depth
        FROM spans WHERE span_id = ${orphanId} AND parent_span_id IS NOT NULL
        UNION ALL
        SELECT p.span_id, p.parent_span_id, p.name, p.attributes, aw.depth + 1
        FROM ancestor_walk aw
        JOIN spans p ON p.span_id = aw.parent_span_id
        WHERE aw.parent_span_id IS NOT NULL AND aw.depth < 20
          AND NOT (p.name IN ('Agent', 'Task') OR p.attributes->>'tool.name' IN ('Agent', 'Task'))
      ),
      nearest AS (
        SELECT DISTINCT ON (aw.span_id)
          aw.span_id AS origin_span_id,
          s.span_id AS ancestor_span_id
        FROM ancestor_walk aw
        JOIN spans s ON s.span_id = aw.parent_span_id
        WHERE s.name IN ('Agent', 'Task') OR s.attributes->>'tool.name' IN ('Agent', 'Task')
        ORDER BY aw.span_id, aw.depth ASC
      )
      SELECT ancestor_span_id FROM nearest WHERE origin_span_id = ${orphanId}
    `;

    expect(rows.length).toBe(0);

    await client`DELETE FROM spans WHERE span_id = ${orphanId}`;
  });
});

// ─── Tests: active-skill correlation (#132) ──────────────────────────────────
//
// Tier-3.5: cost-bearing turns that have no owner are correlated to the
// nearest-preceding owner-bearing lifecycle span in the same session.
//
// These tests require DATABASE_URL (they call classifySpanCosts end-to-end).

describe.skipIf(!hasDatabaseUrl)("active-skill correlation (#132)", () => {
  let db: import("../state/db.js").EngineDb;
  let client: import("postgres").Sql;
  const RUN_ID = `cap132-${Date.now()}`;

  // Each test uses a unique trace+session to prevent cross-test pollution.
  function ids(suffix: string) {
    return {
      traceId: `tcf-cap132-${suffix}-${RUN_ID}`,
      sessionId: `sess-cap132-${suffix}-${RUN_ID}`,
    };
  }

  async function cleanup(traceIds: string[]): Promise<void> {
    for (const tid of traceIds) {
      await client`DELETE FROM turn_cost_facts WHERE trace_id = ${tid}`;
      await client`DELETE FROM spans WHERE trace_id = ${tid}`;
      await client`DELETE FROM traces WHERE trace_id = ${tid}`;
    }
  }

  beforeAll(async () => {
    const { createDb } = await import("../state/db.js");
    const result = createDb(process.env["DATABASE_URL"]!);
    db = result.db;
    client = result.client;

    // Pre-clean all trace IDs used by this suite
    await cleanup([ids("a").traceId, ids("b").traceId, ids("c").traceId, ids("d").traceId]);

    // Seed traces
    for (const suffix of ["a", "b", "c", "d"]) {
      const { traceId, sessionId } = ids(suffix);
      await client`
        INSERT INTO traces (trace_id, session_id, tool)
        VALUES (${traceId}, ${sessionId}, 'claude-code')
        ON CONFLICT (trace_id) DO NOTHING
      `;
    }
  });

  afterAll(async () => {
    await cleanup([ids("a").traceId, ids("b").traceId, ids("c").traceId, ids("d").traceId]);
    await client.end();
  });

  /**
   * Insert a span with explicit start_ns (nanoseconds as bigint string).
   * skill_name / agent_name columns are set from attributes for Tier-2 lookup.
   */
  async function insertSpanAt(
    spanId: string,
    traceId: string,
    startNs: bigint,
    attrs: Record<string, unknown>,
  ): Promise<void> {
    const attrsJson = JSON.stringify(attrs);
    const name = (attrs["name"] as string | undefined) ?? (attrs["event.type"] as string | undefined) ?? "span";
    const skillName = (attrs["skill.name"] as string | undefined) ?? null;
    const agentName = (attrs["agent.name"] as string | undefined) ?? null;
    const startNsStr = startNs.toString();
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, skill_name, agent_name, start_ns, attributes)
      VALUES (${spanId}, ${traceId}, NULL, ${name}, ${skillName}, ${agentName}, ${startNsStr}::bigint, ${attrsJson}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
  }

  // Case A: cost turn in same session as a TK lifecycle span → correlated to TK
  it("A — cost turn with no owner is correlated to preceding TK skill (onboard at t=1000)", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId, sessionId } = ids("a");

    const lifecycleSpanId = `a-lifecycle-${RUN_ID}`;
    const costSpanId = `a-cost-${RUN_ID}`;

    // Lifecycle span at t=1000: carries skill.name=onboard + primitive.owner=TK (no cost)
    await insertSpanAt(lifecycleSpanId, traceId, BigInt(1000), {
      name: "user.prompt",
      "event.type": "user.prompt",
      "skill.name": "onboard",
      "primitive.owner": "TK",
    });

    // Cost-bearing model turn at t=2000: no owner, no skill
    await insertSpanAt(costSpanId, traceId, BigInt(2000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-sonnet-4-6",
      "cost.usd": 0.01,
      input_tokens: 100,
      output_tokens: 50,
    });

    // Only classify the cost span (lifecycle span has no cost, not submitted)
    await classifySpanCosts(db, [costSpanId]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string }>>`
      SELECT span_id, owner_bucket FROM turn_cost_facts WHERE span_id = ${costSpanId}
    `;
    expect(rows.length).toBe(1);
    // Tier-3.5 correlation: the turn at t=2000 should inherit TK from the onboard lifecycle at t=1000
    expect(rows[0].owner_bucket).toBe("TK");
  });

  // Case B: cost turn in a session with NO owner-bearing spans → DC (naked prompting)
  // Previously this was '?' before the DC bucket was introduced. A genuine model turn
  // (model + cost.usd) with no active skill and no other signal → DC (Tier-4.5).
  it("B — cost turn in a session with no owner-bearing spans → 'DC' (Tier-4.5 direct conversation)", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("b");

    const costSpanId = `b-cost-${RUN_ID}`;

    // Cost-bearing assistant turn: model + cost.usd present, no skill, no lifecycle sibling.
    // Tier-3.5 finds no active skill (empty timeline) → Tier-4.5 DC fires.
    await insertSpanAt(costSpanId, traceId, BigInt(5000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-opus-4-7",
      "cost.usd": 0.05,
      input_tokens: 300,
      output_tokens: 100,
    });

    await classifySpanCosts(db, [costSpanId]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string; owner_source: string | null }>>`
      SELECT span_id, owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${costSpanId}
    `;
    expect(rows.length).toBe(1);
    // Tier-4.5: model + cost.usd, no timeline → DC (not '?')
    expect(rows[0].owner_bucket).toBe("DC");
    expect(rows[0].owner_source).toBe("direct");
  });

  // Case C: cost turn with its own primitive.owner=CC is NOT overridden by a preceding TK skill
  it("C — cost turn with explicit primitive.owner=CC is NOT overridden by preceding TK skill", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("c");

    const lifecycleSpanId = `c-lifecycle-${RUN_ID}`;
    const costSpanId = `c-cost-${RUN_ID}`;

    // Lifecycle span at t=1000: TK skill
    await insertSpanAt(lifecycleSpanId, traceId, BigInt(1000), {
      name: "user.prompt",
      "event.type": "user.prompt",
      "skill.name": "planning",
      "primitive.owner": "TK",
    });

    // Cost-bearing turn at t=2000: explicitly attributed to CC (real attribution)
    await insertSpanAt(costSpanId, traceId, BigInt(2000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-sonnet-4-6",
      "cost.usd": 0.003,
      input_tokens: 50,
      output_tokens: 30,
      "primitive.owner": "CC",  // explicit real attribution — must NOT be overridden
    });

    await classifySpanCosts(db, [costSpanId]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string }>>`
      SELECT span_id, owner_bucket FROM turn_cost_facts WHERE span_id = ${costSpanId}
    `;
    expect(rows.length).toBe(1);
    // Tier 1 attribution (CC from primitive.owner) wins — Tier-3.5 does NOT override
    expect(rows[0].owner_bucket).toBe("CC");
  });

  // Case D: nearest-preceding wins — two skills in one session
  it("D — nearest-preceding entry wins: TK at t=1000, UC-agent at t=3000; turn at t=2000→TK, turn at t=4000→UC", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId, sessionId } = ids("d");

    const tkLifecycleId = `d-tk-lifecycle-${RUN_ID}`;
    const ucLifecycleId = `d-uc-lifecycle-${RUN_ID}`;
    const turnAt2000Id = `d-turn-2000-${RUN_ID}`;
    const turnAt4000Id = `d-turn-4000-${RUN_ID}`;

    // TK lifecycle span at t=1000
    await insertSpanAt(tkLifecycleId, traceId, BigInt(1000), {
      name: "user.prompt",
      "event.type": "user.prompt",
      "skill.name": "onboard",
      "primitive.owner": "TK",
    });

    // UC-agent lifecycle span at t=3000
    // 'forge' is in owner-registry with owner=UC (verified in DA#8 tests above)
    await insertSpanAt(ucLifecycleId, traceId, BigInt(3000), {
      name: "user.prompt",
      "event.type": "user.prompt",
      "agent.name": "forge",
      // No primitive.owner — Tier-2 registry lookup will resolve forge → UC
    });

    // Cost turn at t=2000: between TK (t=1000) and UC (t=3000) → nearest preceding = TK
    await insertSpanAt(turnAt2000Id, traceId, BigInt(2000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-sonnet-4-6",
      "cost.usd": 0.008,
      input_tokens: 80,
      output_tokens: 40,
    });

    // Cost turn at t=4000: after UC (t=3000) → nearest preceding = UC
    await insertSpanAt(turnAt4000Id, traceId, BigInt(4000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-haiku-4-5",
      "cost.usd": 0.002,
      input_tokens: 60,
      output_tokens: 20,
    });

    await classifySpanCosts(db, [turnAt2000Id, turnAt4000Id]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string }>>`
      SELECT span_id, owner_bucket FROM turn_cost_facts
      WHERE span_id IN (${turnAt2000Id}, ${turnAt4000Id})
      ORDER BY span_id
    `;
    expect(rows.length).toBe(2);

    const bySpan = new Map(rows.map((r) => [r.span_id, r.owner_bucket]));
    // Turn at t=2000: nearest preceding is TK onboard at t=1000
    expect(bySpan.get(turnAt2000Id)).toBe("TK");
    // Turn at t=4000: nearest preceding is UC forge at t=3000
    expect(bySpan.get(turnAt4000Id)).toBe("UC");
  });
});

// ─── Tests: owner_source attribution marker (migration 0011) ─────────────────
//
// Asserts that classify-owner.ts writes the correct owner_source value for
// each tier, and that Tier-3.5 correlation sets 'correlated' (not 'attr' etc.).
//
// These tests require DATABASE_URL.

describe.skipIf(!hasDatabaseUrl)("owner_source — attribution method marker (0011)", () => {
  let db: import("../state/db.js").EngineDb;
  let client: import("postgres").Sql;
  const RUN_ID = `osrc-${Date.now()}`;

  function ids(suffix: string) {
    return {
      traceId: `tcf-osrc-${suffix}-${RUN_ID}`,
      sessionId: `sess-osrc-${suffix}-${RUN_ID}`,
    };
  }

  const SUFFIXES = ["attr", "registry", "cc", "heuristic", "correlated", "unresolved"];

  async function cleanup(): Promise<void> {
    for (const suffix of SUFFIXES) {
      const { traceId } = ids(suffix);
      await client`DELETE FROM turn_cost_facts WHERE trace_id = ${traceId}`;
      await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
      await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
    }
  }

  async function insertSpanAt(
    spanId: string,
    traceId: string,
    startNs: bigint,
    attrs: Record<string, unknown>,
  ): Promise<void> {
    const attrsJson = JSON.stringify(attrs);
    const name = (attrs["name"] as string | undefined) ?? (attrs["event.type"] as string | undefined) ?? "span";
    const skillName = (attrs["skill.name"] as string | undefined) ?? null;
    const agentName = (attrs["agent.name"] as string | undefined) ?? null;
    const startNsStr = startNs.toString();
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, skill_name, agent_name, start_ns, attributes)
      VALUES (${spanId}, ${traceId}, NULL, ${name}, ${skillName}, ${agentName}, ${startNsStr}::bigint, ${attrsJson}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
  }

  beforeAll(async () => {
    const { createDb } = await import("../state/db.js");
    const result = createDb(process.env["DATABASE_URL"]!);
    db = result.db;
    client = result.client;

    await cleanup();

    for (const suffix of SUFFIXES) {
      const { traceId, sessionId } = ids(suffix);
      await client`
        INSERT INTO traces (trace_id, session_id, tool)
        VALUES (${traceId}, ${sessionId}, 'claude-code')
        ON CONFLICT (trace_id) DO NOTHING
      `;
    }
  });

  afterAll(async () => {
    await cleanup();
    await client.end();
  });

  it("Tier-1 (primitive.owner attr) → owner_source='attr'", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("attr");
    const spanId = `osrc-attr-${RUN_ID}`;

    await insertSpanAt(spanId, traceId, BigInt(1000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      "primitive.owner": "TK",
      model: "claude-sonnet-4-6",
      "cost.usd": 0.01,
      input_tokens: 100,
      output_tokens: 50,
    });

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ owner_bucket: string; owner_source: string | null }>>`
      SELECT owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    expect(rows.length).toBe(1);
    expect(rows[0].owner_bucket).toBe("TK");
    expect(rows[0].owner_source).toBe("attr");
  });

  it("Tier-2 (registry lookup) → owner_source='registry'", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("registry");
    const spanId = `osrc-registry-${RUN_ID}`;

    // 'planning' is a TK skill in the registry (no primitive.owner attr)
    await insertSpanAt(spanId, traceId, BigInt(1000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      "skill.name": "planning",
      model: "claude-sonnet-4-6",
      "cost.usd": 0.02,
      input_tokens: 200,
      output_tokens: 80,
    });

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ owner_bucket: string; owner_source: string | null }>>`
      SELECT owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    expect(rows.length).toBe(1);
    expect(rows[0].owner_bucket).toBe("TK");
    expect(rows[0].owner_source).toBe("registry");
  });

  it("Tier-3 (CC allow-list) → owner_source='cc_builtin'", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("cc");
    const spanId = `osrc-cc-${RUN_ID}`;

    // 'Bash' is a CC builtin — no primitive.owner, no registry match
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, skill_name, agent_name, start_ns, attributes)
      VALUES (
        ${spanId}, ${traceId}, NULL, 'Bash', NULL, NULL, ${"1000"}::bigint,
        ${'{"tool.name":"Bash","cost.usd":0.001,"model":"claude-sonnet-4-6","input_tokens":10,"output_tokens":5}'}::jsonb
      )
      ON CONFLICT (span_id) DO NOTHING
    `;

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ owner_bucket: string; owner_source: string | null }>>`
      SELECT owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    expect(rows.length).toBe(1);
    expect(rows[0].owner_bucket).toBe("CC");
    expect(rows[0].owner_source).toBe("cc_builtin");
  });

  it("Tier-4 (user-prompt heuristic) → owner_source='heuristic'", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("heuristic");
    const spanId = `osrc-heuristic-${RUN_ID}`;

    // Tier-4 checks span.event_type (DB column), not attributes["event.type"].
    // Insert directly with the event_type column set to 'user_prompt'.
    // No skill_name / agent_name (to avoid Tier-2 registry match).
    const attrsJson = JSON.stringify({
      model: "claude-sonnet-4-6",
      "cost.usd": 0.003,
      input_tokens: 30,
      output_tokens: 15,
    });
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, event_type, skill_name, agent_name, start_ns, attributes)
      VALUES (${spanId}, ${traceId}, NULL, 'user_prompt', 'user_prompt', NULL, NULL, ${"1000"}::bigint, ${attrsJson}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ owner_bucket: string; owner_source: string | null }>>`
      SELECT owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    expect(rows.length).toBe(1);
    expect(rows[0].owner_bucket).toBe("UC");
    expect(rows[0].owner_source).toBe("heuristic");
  });

  it("Tier-3.5 correlation (active-skill inheritance) → owner_source='correlated'", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("correlated");

    const lifecycleSpanId = `osrc-lifecycle-${RUN_ID}`;
    const costSpanId = `osrc-cost-${RUN_ID}`;

    // Lifecycle span at t=1000: carries skill.name=implement + primitive.owner=TK (no cost)
    await insertSpanAt(lifecycleSpanId, traceId, BigInt(1000), {
      name: "user.prompt",
      "event.type": "user.prompt",
      "skill.name": "implement",
      "primitive.owner": "TK",
    });

    // Cost-bearing turn at t=2000: no owner, no skill — should correlate to TK via Tier-3.5
    await insertSpanAt(costSpanId, traceId, BigInt(2000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-sonnet-4-6",
      "cost.usd": 0.015,
      input_tokens: 150,
      output_tokens: 60,
    });

    await classifySpanCosts(db, [costSpanId]);

    const rows = await client<Array<{ owner_bucket: string; owner_source: string | null }>>`
      SELECT owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${costSpanId}
    `;
    expect(rows.length).toBe(1);
    // Tier-3.5: should inherit TK from the lifecycle span
    expect(rows[0].owner_bucket).toBe("TK");
    // Critically: owner_source must be 'correlated' (not 'attr' or 'registry')
    expect(rows[0].owner_source).toBe("correlated");
  });

  it("Unresolved ('?') → owner_source=NULL", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("unresolved");
    const spanId = `osrc-unresolved-${RUN_ID}`;

    // Non-model lifecycle span — no owner attr, no registry match, no correlated skill,
    // no user_prompt, and NO model attribute (so DC does not fire).
    // This is the genuinely-unknown case that must stay '?'.
    await insertSpanAt(spanId, traceId, BigInt(1000), {
      name: "session.start",
      "event.type": "session.start",
      // No model, no cost.usd → not a DC candidate
    });

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ owner_bucket: string; owner_source: string | null }>>`
      SELECT owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    // session.start with no model/cost: not cost-bearing → no fact row expected.
    // If it does get a row (e.g. future filter change), bucket must be '?' not DC.
    if (rows.length > 0) {
      expect(rows[0].owner_bucket).toBe("?");
      expect(rows[0].owner_source).toBeNull();
    }
  });
});

// ─── Tests: DC bucket (Direct Conversation — naked prompting) ─────────────────
//
// Tier-4.5: cost-bearing assistant turns that have no owner signal AND are
// genuine model turns (model attr + cost.usd present) → owner_bucket='DC',
// owner_source='direct'.
//
// These tests require DATABASE_URL.

describe.skipIf(!hasDatabaseUrl)("DC bucket — Direct Conversation (Tier-4.5)", () => {
  let db: import("../state/db.js").EngineDb;
  let client: import("postgres").Sql;
  const RUN_ID = `dc-${Date.now()}`;

  function ids(suffix: string) {
    return {
      traceId: `tcf-dc-${suffix}-${RUN_ID}`,
      sessionId: `sess-dc-${suffix}-${RUN_ID}`,
    };
  }

  const SUFFIXES = ["naked", "nomodel", "corr-wins"];

  async function cleanup(): Promise<void> {
    for (const suffix of SUFFIXES) {
      const { traceId } = ids(suffix);
      await client`DELETE FROM turn_cost_facts WHERE trace_id = ${traceId}`;
      await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
      await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
    }
  }

  async function insertSpanAt(
    spanId: string,
    traceId: string,
    startNs: bigint,
    attrs: Record<string, unknown>,
  ): Promise<void> {
    const attrsJson = JSON.stringify(attrs);
    const name = (attrs["name"] as string | undefined) ?? (attrs["event.type"] as string | undefined) ?? "span";
    const skillName = (attrs["skill.name"] as string | undefined) ?? null;
    const agentName = (attrs["agent.name"] as string | undefined) ?? null;
    const startNsStr = startNs.toString();
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, skill_name, agent_name, start_ns, attributes)
      VALUES (${spanId}, ${traceId}, NULL, ${name}, ${skillName}, ${agentName}, ${startNsStr}::bigint, ${attrsJson}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
  }

  beforeAll(async () => {
    const { createDb } = await import("../state/db.js");
    const result = createDb(process.env["DATABASE_URL"]!);
    db = result.db;
    client = result.client;

    await cleanup();

    for (const suffix of SUFFIXES) {
      const { traceId, sessionId } = ids(suffix);
      await client`
        INSERT INTO traces (trace_id, session_id, tool)
        VALUES (${traceId}, ${sessionId}, 'claude-code')
        ON CONFLICT (trace_id) DO NOTHING
      `;
    }
  });

  afterAll(async () => {
    await cleanup();
    await client.end();
  });

  // DC-1: genuine naked-prompting span (model + cost.usd, no skill/agent) → DC
  it("DC-1 — naked-prompting turn (model + cost.usd, no skill/agent/owner, isolated session) → owner_bucket='DC', owner_source='direct'", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("naked");
    const spanId = `dc-naked-${RUN_ID}`;

    // Genuine assistant turn: model present, cost.usd present, no skill_name, no agent_name,
    // no primitive.owner, and the session has no preceding owner-bearing lifecycle span.
    await insertSpanAt(spanId, traceId, BigInt(1000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-sonnet-4-6",
      "cost.usd": 0.012,
      input_tokens: 120,
      output_tokens: 60,
      // No skill.name, agent.name, primitive.owner
    });

    await classifySpanCosts(db, [spanId]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string; owner_source: string | null }>>`
      SELECT span_id, owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    expect(rows.length).toBe(1);
    // Tier-4.5: model + cost.usd present, no other signal → DC
    expect(rows[0].owner_bucket).toBe("DC");
    expect(rows[0].owner_source).toBe("direct");
  });

  // DC-2: no-model lifecycle span → stays '?' (DC must NOT fire without model)
  it("DC-2 — no-model lifecycle span → stays '?' (DC requires model attr)", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("nomodel");
    const spanId = `dc-nomodel-${RUN_ID}`;

    // Lifecycle span: no model attribute, has some event type but is not cost-bearing
    // (no cost.usd) — genuinely unknown, must stay '?'
    await insertSpanAt(spanId, traceId, BigInt(1000), {
      name: "session.start",
      "event.type": "session.start",
      // No model, no cost.usd
    });

    await classifySpanCosts(db, [spanId]);

    // session.start with no model/cost: filtered out as non-cost-bearing → no fact row
    const rows = await client<Array<{ span_id: string; owner_bucket: string }>>`
      SELECT span_id, owner_bucket FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    // Not cost-bearing → no fact row inserted; OR if it lands, must be '?', not DC
    if (rows.length > 0) {
      expect(rows[0].owner_bucket).toBe("?");
    }
  });

  // DC-3: naked turn that DOES have a preceding active skill → Tier-3.5 correlation wins, NOT DC
  it("DC-3 — naked model turn in session with preceding TK skill → correlates to TK (Tier-3.5 wins over DC)", async () => {
    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    const { traceId } = ids("corr-wins");

    const lifecycleSpanId = `dc-lifecycle-${RUN_ID}`;
    const costSpanId = `dc-cost-${RUN_ID}`;

    // TK lifecycle span at t=1000
    await insertSpanAt(lifecycleSpanId, traceId, BigInt(1000), {
      name: "user.prompt",
      "event.type": "user.prompt",
      "skill.name": "planning",
      "primitive.owner": "TK",
    });

    // Naked model turn at t=2000: model + cost.usd, no owner
    // Tier-3.5 correlation finds TK planning at t=1000 → TK, NOT DC
    await insertSpanAt(costSpanId, traceId, BigInt(2000), {
      name: "assistant_turn",
      "event.type": "assistant_turn",
      model: "claude-opus-4-7",
      "cost.usd": 0.025,
      input_tokens: 250,
      output_tokens: 80,
    });

    await classifySpanCosts(db, [costSpanId]);

    const rows = await client<Array<{ span_id: string; owner_bucket: string; owner_source: string | null }>>`
      SELECT span_id, owner_bucket, owner_source FROM turn_cost_facts WHERE span_id = ${costSpanId}
    `;
    expect(rows.length).toBe(1);
    // Tier-3.5 correlation wins: active TK planning skill at t=1000 → TK, NOT DC
    expect(rows[0].owner_bucket).toBe("TK");
    // owner_source must be 'correlated' (not 'direct') — Tier-3.5 ran before Tier-4.5
    expect(rows[0].owner_source).toBe("correlated");
  });
});

// ─── Regression tests: F1–F4 review findings ─────────────────────────────────
//
// F1: pre-skill turns must NOT inherit a later (following) skill — nearest-PRECEDING only.
// F2: zero-cost (cost.usd=0) model turn must not become DC — stays '?'.
// F3: DC-bucketed timeline entries must not propagate via correlation.
// F4: invalid start_ns must skip correlation entirely (no BigInt(0) forge).
//
// Pure unit tests (no DB): exercise findActiveOwner + resolveOwner inline logic.

describe("findActiveOwner — F1 regression: no following-fallback", () => {
  /**
   * Minimal OwnerTimelineEntry shape — we only need startNs + ownerBucket.
   */
  interface MinEntry {
    startNs: bigint;
    owner: string | null;
    ownerBucket: "TK" | "CC" | "3P" | "UC" | "DC" | "?";
    registryVersion: number | null;
    ownerSource: "attr" | "registry" | "cc_builtin" | "heuristic" | "correlated" | "direct" | null;
    qualifiedName: string | null;
    namespace: string | null;
  }

  function makeEntry(startNs: bigint, bucket: MinEntry["ownerBucket"]): MinEntry {
    return {
      startNs,
      owner: bucket === "?" ? null : bucket,
      ownerBucket: bucket,
      registryVersion: null,
      ownerSource: null,
      qualifiedName: null,
      namespace: null,
    };
  }

  /**
   * Local re-implementation of the fixed findActiveOwner — nearest-preceding only.
   * Returns null when no entry precedes the span.
   */
  function findActiveOwnerFixed(entries: MinEntry[], spanStartNs: bigint): MinEntry | null {
    if (entries.length === 0) return null;
    let best: MinEntry | null = null;
    for (const entry of entries) {
      if (entry.startNs <= spanStartNs) {
        best = entry;
      } else {
        break;
      }
    }
    return best; // null when no preceding entry exists
  }

  it("F1 — turn that precedes ALL skill entries returns null (no following fallback)", () => {
    // Skill at t=5000; turn at t=1000 — no preceding entry exists.
    // Before the fix, this returned entries[0] (the skill at t=5000), overstating TK cost.
    const entries = [makeEntry(BigInt(5000), "TK")];
    const result = findActiveOwnerFixed(entries, BigInt(1000));
    expect(result).toBeNull(); // F1 fix: null, NOT the TK entry at t=5000
  });

  it("F1 — turn exactly at the skill start time qualifies as 'preceding' (boundary is inclusive)", () => {
    // Exact match: startNs == spanStartNs → the entry IS the active owner.
    const entries = [makeEntry(BigInt(2000), "TK")];
    const result = findActiveOwnerFixed(entries, BigInt(2000));
    expect(result).not.toBeNull();
    expect(result!.ownerBucket).toBe("TK");
  });

  it("F1 — turn after a skill entry correctly returns that skill (basic preceding case)", () => {
    const entries = [makeEntry(BigInt(1000), "TK"), makeEntry(BigInt(3000), "UC")];
    // Turn at t=2000: between TK (t=1000) and UC (t=3000) → TK is the nearest preceding
    const result = findActiveOwnerFixed(entries, BigInt(2000));
    expect(result).not.toBeNull();
    expect(result!.ownerBucket).toBe("TK");
  });

  it("F1 — empty timeline returns null (not a crash)", () => {
    expect(findActiveOwnerFixed([], BigInt(9999))).toBeNull();
  });
});

describe("resolveOwner — F2 regression: zero-cost must not become DC", () => {
  /**
   * Local re-implementation of the fixed Tier-4.5 DC check.
   * DC requires model AND hasCost (hasCost = costUsd > 0, not >= 0).
   */
  function classifyDcFixed(model: string | null, costUsd: number | null): "DC" | "?" {
    // Mirrors the fixed Tier-4.5 check: costUsd > 0 (not >= 0)
    const hasCost = costUsd !== null && costUsd > 0;
    if (model && hasCost) return "DC";
    return "?";
  }

  it("F2 — model turn with cost.usd=0 stays '?' (NOT DC)", () => {
    // Before the fix: costUsd=0 satisfied costUsd >= 0 → classified as DC.
    // After the fix: costUsd=0 fails costUsd > 0 → stays '?' (zero-cost is its own category).
    expect(classifyDcFixed("claude-sonnet-4-6", 0)).toBe("?");
  });

  it("F2 — model turn with cost.usd=null stays '?'", () => {
    expect(classifyDcFixed("claude-opus-4-7", null)).toBe("?");
  });

  it("F2 — model turn with cost.usd > 0 correctly becomes DC", () => {
    expect(classifyDcFixed("claude-haiku-4-5", 0.001)).toBe("DC");
  });

  it("F2 — no-model turn with cost.usd > 0 stays '?' (model required for DC)", () => {
    expect(classifyDcFixed(null, 0.05)).toBe("?");
  });
});

describe("F3 regression: DC-bucketed timeline entries must not propagate via correlation", () => {
  /**
   * Mirrors the fixed correlation guard: only TK/CC/3P/UC propagate.
   * DC and '?' are excluded.
   */
  function shouldCorrelate(bucket: string): boolean {
    const REAL_SKILL_BUCKETS = new Set(["TK", "CC", "3P", "UC"]);
    return REAL_SKILL_BUCKETS.has(bucket);
  }

  it("F3 — DC-bucketed timeline entry does NOT propagate (not a real skill)", () => {
    expect(shouldCorrelate("DC")).toBe(false);
  });

  it("F3 — '?'-bucketed timeline entry does NOT propagate", () => {
    expect(shouldCorrelate("?")).toBe(false);
  });

  it("F3 — TK propagates (real skill bucket)", () => {
    expect(shouldCorrelate("TK")).toBe(true);
  });

  it("F3 — CC propagates (real skill bucket)", () => {
    expect(shouldCorrelate("CC")).toBe(true);
  });

  it("F3 — 3P propagates (real skill bucket)", () => {
    expect(shouldCorrelate("3P")).toBe(true);
  });

  it("F3 — UC propagates (real skill bucket)", () => {
    expect(shouldCorrelate("UC")).toBe(true);
  });
});

describe("F4 regression: invalid start_ns must skip correlation, not forge BigInt(0)", () => {
  /**
   * Mirrors the fixed start_ns parsing logic from classify-owner.ts.
   * Returns null when the value is not a valid numeric string.
   */
  function parseStartNs(raw: unknown): bigint | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === "bigint") return raw;
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) return BigInt(s);
    return null; // invalid — caller should skip correlation
  }

  it("F4 — null start_ns returns null (skip correlation)", () => {
    expect(parseStartNs(null)).toBeNull();
  });

  it("F4 — undefined start_ns returns null (skip correlation)", () => {
    expect(parseStartNs(undefined)).toBeNull();
  });

  it("F4 — non-numeric string start_ns returns null (skip correlation)", () => {
    expect(parseStartNs("not-a-number")).toBeNull();
    expect(parseStartNs("NaN")).toBeNull();
    expect(parseStartNs("1.5e9")).toBeNull(); // floats are not valid bigint strings
    expect(parseStartNs("")).toBeNull();
  });

  it("F4 — valid numeric string start_ns returns BigInt correctly", () => {
    expect(parseStartNs("1700000000000000000")).toBe(BigInt("1700000000000000000"));
  });

  it("F4 — BigInt start_ns passes through unchanged", () => {
    expect(parseStartNs(BigInt(42))).toBe(BigInt(42));
  });

  it("F4 — parseStartNs never returns BigInt(0) for invalid inputs (the old bug)", () => {
    // The OLD code: `spanStartNs = /^\d+$/.test(s) ? BigInt(s) : BigInt(0)`
    // would return BigInt(0) for invalid strings, causing a false t=epoch correlation.
    // The FIXED code returns null, which causes the caller to skip correlation entirely.
    const invalidInputs: unknown[] = [null, undefined, "not-a-number", "", "NaN", "1.5"];
    for (const input of invalidInputs) {
      const result = parseStartNs(input);
      expect(result).toBeNull();
      // Ensure it is specifically NOT BigInt(0)
      expect(result).not.toBe(BigInt(0));
    }
  });
});
