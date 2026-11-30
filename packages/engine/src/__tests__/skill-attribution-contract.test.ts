/**
 * skill-attribution-contract.test.ts
 *
 * Locks the ingest → spans.skill_name contract that the persist.ts regression
 * broke (column stayed 0/74592 NULL while the raw attribute survived, so DAG /
 * Story / Trace / Span each read a different "truth"). If the normalizer ever
 * stops populating skillName from the skill.name attribute, or the canonical
 * single-format invariant drifts, this fails CI.
 */

import { describe, it, expect } from "vitest";
import { canonicalSkillName, isToolkitSkill } from "@arth/shared";
import { normalizeHookSpans } from "../ingestion/otlp-normalize.js";
import type { HookSpanLine, HookRootFile } from "../ingestion/otlp-normalize.js";

describe("canonicalSkillName — single bare-name format", () => {
  it("strips namespace / derivation prefixes to one canonical form", () => {
    expect(canonicalSkillName("qa")).toBe("qa");
    expect(canonicalSkillName("toolkit:qa")).toBe("qa");
    expect(canonicalSkillName("claude-builtin:foo")).toBe("foo");
    expect(canonicalSkillName("prime:fix")).toBe("fix");
  });

  it("treats the freeform sentinel and blanks as 'no skill' (naked stays naked)", () => {
    expect(canonicalSkillName("freeform")).toBeNull();
    expect(canonicalSkillName("")).toBeNull();
    expect(canonicalSkillName(null)).toBeNull();
    expect(canonicalSkillName(undefined)).toBeNull();
  });
});

describe("isToolkitSkill — registry-backed membership (not a hardcoded set)", () => {
  it("classifies toolkit skills regardless of prefix", () => {
    expect(isToolkitSkill("qa")).toBe(true);
    expect(isToolkitSkill("toolkit:qa")).toBe(true);
    expect(isToolkitSkill("prime:fix")).toBe(true);
  });
  it("rejects unknown names and freeform", () => {
    expect(isToolkitSkill("definitely-not-a-skill")).toBe(false);
    expect(isToolkitSkill("freeform")).toBe(false);
  });
});

describe("ingest contract — normalizer populates the skill_name column", () => {
  const root: HookRootFile = {
    trace_id: "t1",
    span_id: "root",
    session_id: "sess-1",
    project_dir: "/home/dev/work/acme-app",
  };

  function line(span_id: string, attrs: Record<string, unknown>): HookSpanLine {
    return { name: "PreToolUse", trace_id: "t1", span_id, start_ns: 1_000, end_ns: 2_000, attrs };
  }

  it("maps attributes['skill.name'] onto spanRow.skillName (the column), canonicalised", () => {
    const { spans } = normalizeHookSpans(
      [
        line("s1", { "skill.name": "qa" }),
        line("s2", { "skill.name": "toolkit:qa" }),
        line("s3", { "skill.name": "prime:fix" }),
      ],
      root,
    );
    expect(spans.find((s) => s.spanId === "s1")?.skillName).toBe("qa");
    expect(spans.find((s) => s.spanId === "s2")?.skillName).toBe("qa");
    expect(spans.find((s) => s.spanId === "s3")?.skillName).toBe("fix");
  });

  it("normalises project_id to basename so one repo isn't split into two projects", () => {
    const { traces } = normalizeHookSpans([line("s1", { "skill.name": "qa" })], root);
    const trace = traces.get("t1");
    expect(trace?.projectId).toBe("acme-app");
  });

  it("sets traces.skill_name to the most-frequent span skill", () => {
    const { traces } = normalizeHookSpans(
      [
        line("s1", { "skill.name": "qa" }),
        line("s2", { "skill.name": "qa" }),
        line("s3", { "skill.name": "planning" }),
      ],
      root,
    );
    expect(traces.get("t1")?.skillName).toBe("qa");
  });
});
