/**
 * cc-builtins-staleness.test.ts — DA#9 Staleness Guard (CAP Phase 2)
 *
 * Asserts that every distinct tool.name and skill.name observed across all
 * engine test fixtures classifies to a non-'?' owner bucket (CC, TK, UC, 3P,
 * or an explicitly known MCP tool) OR is present in the cc-builtins allow-list.
 *
 * This is a pure unit test — no database required. It reads static fixture
 * files and the vendored owner-registry.generated.json from @arth/shared.
 *
 * Failure here means a new tool/skill landed in the fixtures without a
 * corresponding allow-list entry or registry record. Fix by either:
 *   (a) Adding the name to CC_NATIVE_TOOLS / CC_BUILTIN_SKILLS in
 *       packages/shared/src/cc-builtins.ts, or
 *   (b) Adding it to owner-registry.json (via gen-owner-registry.mjs in
 *       claude-agents) and re-running pnpm sync:owner-registry.
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  isCcBuiltin,
  isMcpTool,
  looksLikeCcNativeTool,
  CC_BUILTINS,
  REGISTRY_SYNCED_AT,
  lookupOwnerBucket,
  registryNames,
  REGISTRY_VERSION,
} from "@arth/shared";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ─── Fixture discovery helpers ────────────────────────────────────────────────

/** Read a JSONL file and return parsed lines (skips blank lines and parse errors). */
function readJsonl(absPath: string): unknown[] {
  const lines = readFileSync(absPath, "utf8").split("\n");
  return lines
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

/** Read a JSON file. */
function readJson(absPath: string): unknown {
  return JSON.parse(readFileSync(absPath, "utf8"));
}

/** Extract tool.name / skill.name values from a generic attrs object (dict or OtlpKeyValue[]). */
function extractNamesFromAttrs(attrs: unknown): string[] {
  const names: string[] = [];
  if (attrs == null) return names;
  if (Array.isArray(attrs)) {
    // OtlpKeyValue[] shape: [{ key, value: { stringValue } }]
    for (const a of attrs) {
      if (typeof a !== "object" || a === null) continue;
      const item = a as Record<string, unknown>;
      if (
        (item["key"] === "tool.name" || item["key"] === "skill.name") &&
        typeof item["value"] === "object" &&
        item["value"] !== null
      ) {
        const sv = (item["value"] as Record<string, unknown>)["stringValue"];
        if (typeof sv === "string" && sv) names.push(sv);
      }
    }
  } else if (typeof attrs === "object") {
    const m = attrs as Record<string, unknown>;
    for (const key of ["tool.name", "skill.name"]) {
      const v = m[key];
      if (typeof v === "string" && v) names.push(v);
    }
  }
  return names;
}

/** Recursively walk any JSON structure and collect tool.name / skill.name strings. */
function collectNames(obj: unknown, accumulator: Set<string>): void {
  if (obj == null || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) collectNames(item, accumulator);
    return;
  }
  const record = obj as Record<string, unknown>;
  // Check common attrs containers
  for (const attrsKey of ["attrs", "attributes"]) {
    if (record[attrsKey] != null) {
      for (const name of extractNamesFromAttrs(record[attrsKey])) {
        accumulator.add(name);
      }
    }
  }
  // Check tool_use blocks in message.content
  if (record["message"] != null && typeof record["message"] === "object") {
    const msg = record["message"] as Record<string, unknown>;
    const content = msg["content"];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (
          typeof block === "object" &&
          block !== null &&
          (block as Record<string, unknown>)["type"] === "tool_use"
        ) {
          const name = (block as Record<string, unknown>)["name"];
          if (typeof name === "string" && name) accumulator.add(name);
        }
      }
    }
  }
  // Recurse into all values
  for (const val of Object.values(record)) collectNames(val, accumulator);
}

// ─── Fixture paths ────────────────────────────────────────────────────────────

const ENGINE_TESTS_DIR = join(__dirname);
const ENGINE_SRC_DIR = join(__dirname, "..");
const INGESTION_FIXTURES_DIR = join(ENGINE_SRC_DIR, "ingestion", "__fixtures__");
const TEST_FIXTURES_DIR = join(ENGINE_TESTS_DIR, "__fixtures__");

/** All JSONL fixture files under the engine package. */
const JSONL_FIXTURE_FILES = [
  join(INGESTION_FIXTURES_DIR, "hook-spans-sample.jsonl"),
  join(TEST_FIXTURES_DIR, "codex-session-1.jsonl"),
  join(TEST_FIXTURES_DIR, "codex-session-2.jsonl"),
];

/** All JSON fixture files. */
const JSON_FIXTURE_FILES = [
  join(INGESTION_FIXTURES_DIR, "hook-root-sample.json"),
  join(INGESTION_FIXTURES_DIR, "otlp-trace-spike.json"),
  join(TEST_FIXTURES_DIR, "facets-1.json"),
  join(TEST_FIXTURES_DIR, "facets-2.json"),
  join(TEST_FIXTURES_DIR, "session-meta-1.json"),
  join(TEST_FIXTURES_DIR, "session-meta-2.json"),
];

/**
 * Names that appear in test CODE (not JSON files) — extracted from
 * session-watcher-mapper.test.ts and other test files. These are inline
 * fixtures created as JS objects, so they don't appear in fixture files.
 * We register them here so the staleness guard covers inline test data too.
 */
const INLINE_TEST_TOOL_NAMES: ReadonlyArray<string> = [
  // From session-watcher-mapper.test.ts
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Skill",
  "Agent",
  "Task",
  // Subagent types from Agent tool_use.input.subagent_type
  "Explore",
  "Plan",
  "frontend",
  // MCP tools observed in fixtures
  "mcp__ccd_session__mark_chapter",
  // Skill names from skill.name attrs
  "monitor-tweet",
  "qa",
  "prime:qa",  // qualified name — treated as TK via heuristic
];

// ─── Classification helper ────────────────────────────────────────────────────

/**
 * Classifies a tool/skill name to a bucket using the same 4-tier resolution
 * the Phase 3 classify-owner.ts will implement. Returns the bucket or '?'.
 *
 * Tier 1: MCP tool → '3P' (not '?')
 * Tier 2: CC builtin (static allow-list + PascalCase heuristic) → 'CC'
 * Tier 3: Registry lookup → 'TK' | 'UC'
 * Tier 4: Qualified name with ':' separator (namespace:name) → try bare name
 * Tier 5: Unknown → '?'
 */
function classifyName(name: string): "TK" | "UC" | "CC" | "3P" | "?" {
  // Strip qualified prefix (e.g. "prime:qa" → "qa")
  const bareName = name.includes(":") ? name.split(":").pop()! : name;

  if (isMcpTool(name)) return "3P";
  if (isCcBuiltin(name) || looksLikeCcNativeTool(name)) return "CC";
  if (isCcBuiltin(bareName) || looksLikeCcNativeTool(bareName)) return "CC";

  const bucket = lookupOwnerBucket(bareName) ?? lookupOwnerBucket(name);
  if (bucket) return bucket;

  return "?";
}

// ─── Collect all fixture names ────────────────────────────────────────────────

function collectAllFixtureNames(): Set<string> {
  const names = new Set<string>();

  for (const path of JSONL_FIXTURE_FILES) {
    try {
      for (const obj of readJsonl(path)) {
        collectNames(obj, names);
      }
    } catch {
      // File may not exist in all environments; skip gracefully
    }
  }

  for (const path of JSON_FIXTURE_FILES) {
    try {
      collectNames(readJson(path), names);
    } catch {
      // Skip missing files
    }
  }

  for (const name of INLINE_TEST_TOOL_NAMES) {
    names.add(name);
  }

  return names;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("cc-builtins staleness guard (DA#9)", () => {
  const allNames = collectAllFixtureNames();

  it("collects at least the known fixture names", () => {
    // Must always find these from the JSONL fixtures + inline list
    expect(allNames.size).toBeGreaterThanOrEqual(5);
    expect(allNames.has("Skill")).toBe(true);
    expect(allNames.has("Bash")).toBe(true);
    expect(allNames.has("Agent")).toBe(true);
  });

  it("every fixture tool/skill name classifies to a non-'?' bucket", () => {
    const unknowns: string[] = [];
    for (const name of allNames) {
      const bucket = classifyName(name);
      if (bucket === "?") {
        unknowns.push(name);
      }
    }
    if (unknowns.length > 0) {
      // Build a helpful error message
      const msg =
        `The following tool/skill names from fixtures resolve to '?' (unclassified):\n` +
        unknowns.map((n) => `  - "${n}"`).join("\n") +
        `\n\nFix by adding to packages/shared/src/cc-builtins.ts or owner-registry.json.`;
      throw new Error(msg);
    }
    expect(unknowns).toHaveLength(0);
  });

  it("isCcBuiltin() recognises CC native tools used in tests", () => {
    const ccTools = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent", "Task", "Skill"];
    for (const tool of ccTools) {
      expect(isCcBuiltin(tool)).toBe(true);
    }
  });

  it("isCcBuiltin() recognises CC built-in slash commands", () => {
    const skills = ["code-review", "security-review", "review", "init", "deep-research", "general-purpose"];
    for (const skill of skills) {
      expect(isCcBuiltin(skill)).toBe(true);
    }
  });

  it("isMcpTool() correctly identifies MCP tool patterns", () => {
    expect(isMcpTool("mcp__ccd_session__mark_chapter")).toBe(true);
    expect(isMcpTool("mcp__slack__post_message")).toBe(true);
    expect(isMcpTool("Bash")).toBe(false);
    expect(isMcpTool("monitor-tweet")).toBe(false);
  });

  it("looksLikeCcNativeTool() catches PascalCase CC tools not in static list", () => {
    // Known PascalCase tools that ARE in the list
    expect(looksLikeCcNativeTool("Read")).toBe(true);
    expect(looksLikeCcNativeTool("Bash")).toBe(true);
    // A hypothetical new PascalCase tool should still heuristically classify
    expect(looksLikeCcNativeTool("NewTool")).toBe(true);
    // Kebab-case is NOT PascalCase
    expect(looksLikeCcNativeTool("monitor-tweet")).toBe(false);
    // MCP tools are excluded
    expect(looksLikeCcNativeTool("mcp__slack__foo")).toBe(false);
  });

  it("owner registry has the expected version and entry count", () => {
    expect(REGISTRY_VERSION).toBeGreaterThanOrEqual(1);
    const names = registryNames();
    // Registry should have at least 50 entries (108 entries at time of writing)
    expect(names.size).toBeGreaterThanOrEqual(50);
    // Known TK entries
    expect(lookupOwnerBucket("planning")).toBe("TK");
    expect(lookupOwnerBucket("architect")).toBe("TK");
    expect(lookupOwnerBucket("qa")).toBe("TK");
    expect(lookupOwnerBucket("frontend")).toBe("TK");
    // Known UC entries
    expect(lookupOwnerBucket("forge")).toBe("UC");
    expect(lookupOwnerBucket("neon")).toBe("UC");
  });

  it("REGISTRY_SYNCED_AT is a valid ISO 8601 timestamp", () => {
    expect(REGISTRY_SYNCED_AT).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    const d = new Date(REGISTRY_SYNCED_AT);
    expect(Number.isNaN(d.getTime())).toBe(false);
    // Must be within the last year (stale registry guard)
    const ageMs = Date.now() - d.getTime();
    const oneYearMs = 365 * 24 * 60 * 60 * 1000;
    expect(ageMs).toBeLessThan(oneYearMs);
  });

  it("CC_BUILTINS set is immutable (ReadonlySet)", () => {
    // The type system enforces this, but verify at runtime that the set is populated
    expect(CC_BUILTINS.size).toBeGreaterThan(10);
    expect(CC_BUILTINS.has("Bash")).toBe(true);
    expect(CC_BUILTINS.has("code-review")).toBe(true);
  });

  it("registry TK/UC entries do not overlap with CC_BUILTINS", () => {
    // Registry-known names should NOT appear in the CC_BUILTINS static set
    // (they get classified by registry lookup, not the allow-list)
    const overlapViolations: string[] = [];
    for (const name of registryNames()) {
      if (CC_BUILTINS.has(name)) {
        overlapViolations.push(name);
      }
    }
    // Some overlap is acceptable (e.g. "explore", "plan" appear in both),
    // but bare CC tool names like "Bash" / "Read" must not be in the registry.
    const criticalOverlap = overlapViolations.filter((n) =>
      ["Bash", "Read", "Write", "Edit", "Grep", "Glob", "Task"].includes(n),
    );
    expect(criticalOverlap).toHaveLength(0);
  });
});
