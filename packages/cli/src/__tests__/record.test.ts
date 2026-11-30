/**
 * record.test.ts — unit tests for CLI record command pure logic.
 *
 * Tests the exported pure helpers from record.ts that do not require
 * a live database or filesystem:
 *   - inferSessionSuccess: success heuristics across task types and tools
 *
 * No database or network access required.
 */

import { describe, it, expect } from "vitest";
import { inferSessionSuccess } from "../commands/record.js";
import type { SessionSnapshot } from "@arth/engine";

// ─── Minimal SessionSnapshot builder ─────────────────────────────────────────

function makeSession(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    sessionId: "sess-test",
    tool: "claude-code",
    taskType: "implementation",
    status: "completed",
    startTime: "2025-01-01T00:00:00.000Z",
    elapsedSecs: 120,
    costUsd: 0.10,
    toolCalls: 5,
    filesModified: 2,
    result: "Successfully implemented the feature with all tests passing.",
    summary: "",
    model: "claude-opus-4-8",
    workflow: [],
    facets: undefined,
    branch: "main",
    subagents: [],
    latestActivity: "",
    phases: [],
    workflowId: "sess-test",
    workflowName: "test session",
    merged: false,
    ...overrides,
  } as SessionSnapshot;
}

// ─── Failed status overrides all heuristics ───────────────────────────────────

describe("inferSessionSuccess — failed status", () => {
  it("returns false when status=failed, regardless of other signals", () => {
    const session = makeSession({
      status: "failed",
      toolCalls: 10,
      filesModified: 5,
      result: "A very long result string that would otherwise pass the length check easily.",
    });
    expect(inferSessionSuccess(session)).toBe(false);
  });

  it("returns false for failed status even with large toolCalls count", () => {
    expect(inferSessionSuccess(makeSession({ status: "failed", toolCalls: 100 }))).toBe(false);
  });
});

// ─── Planning / code-review / research — result-based success ────────────────

describe("inferSessionSuccess — planning/code-review/research task types", () => {
  it("planning: returns true when toolCalls>2 AND result>20 chars", () => {
    const session = makeSession({
      taskType: "planning",
      toolCalls: 3,
      filesModified: 0,     // no file writes needed for planning
      result: "A detailed implementation plan for the feature.",
    });
    expect(inferSessionSuccess(session)).toBe(true);
  });

  it("planning: returns false when toolCalls≤2 even with long result", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "planning",
      toolCalls: 2,
      result: "A detailed implementation plan for the feature.",
    }))).toBe(false);
  });

  it("planning: returns false when result≤20 chars even with many tool calls", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "planning",
      toolCalls: 10,
      result: "Short result",   // 12 chars — fails
    }))).toBe(false);
  });

  it("code-review: requires toolCalls>2 and result>20 chars (no files needed)", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "code-review",
      toolCalls: 4,
      filesModified: 0,
      result: "Found 3 issues in the authentication module.",
    }))).toBe(true);
  });

  it("research: same heuristic — toolCalls>2 and result>20", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "research",
      toolCalls: 5,
      filesModified: 0,
      result: "Research shows that the approach is viable.",
    }))).toBe(true);
  });

  it("research: returns false when both conditions unmet", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "research",
      toolCalls: 1,
      result: "Brief.",
    }))).toBe(false);
  });
});

// ─── codex-cli — result-based (no file writes needed) ─────────────────────────

describe("inferSessionSuccess — codex-cli tool", () => {
  it("codex-cli: returns true on toolCalls>2 AND result>20 chars", () => {
    expect(inferSessionSuccess(makeSession({
      tool: "codex-cli",
      taskType: "implementation",   // would normally need filesModified
      toolCalls: 4,
      filesModified: 0,
      result: "Successfully implemented the requested change.",
    }))).toBe(true);
  });

  it("codex-cli: returns false when result too short", () => {
    expect(inferSessionSuccess(makeSession({
      tool: "codex-cli",
      toolCalls: 5,
      filesModified: 3,
      result: "Done.",   // 5 chars
    }))).toBe(false);
  });

  it("codex-cli: returns false when toolCalls≤2", () => {
    expect(inferSessionSuccess(makeSession({
      tool: "codex-cli",
      toolCalls: 2,
      result: "Successfully implemented the requested change.",
    }))).toBe(false);
  });
});

// ─── Default path — implementation/testing/refactoring: needs file writes ─────

describe("inferSessionSuccess — implementation/testing/refactoring (file writes)", () => {
  it("implementation: returns true when toolCalls>2 AND filesModified>0", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "implementation",
      toolCalls: 4,
      filesModified: 2,
      result: "Done.",   // short result is OK for this path
    }))).toBe(true);
  });

  it("implementation: returns false when filesModified=0", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "implementation",
      toolCalls: 10,
      filesModified: 0,
      result: "A long result that would otherwise pass.",
    }))).toBe(false);
  });

  it("implementation: returns false when toolCalls≤2", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "implementation",
      toolCalls: 1,
      filesModified: 5,
    }))).toBe(false);
  });

  it("testing: requires toolCalls>2 AND filesModified>0", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "testing",
      toolCalls: 3,
      filesModified: 1,
    }))).toBe(true);

    expect(inferSessionSuccess(makeSession({
      taskType: "testing",
      toolCalls: 3,
      filesModified: 0,
    }))).toBe(false);
  });

  it("refactoring: requires toolCalls>2 AND filesModified>0", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "refactoring",
      toolCalls: 5,
      filesModified: 3,
    }))).toBe(true);
  });

  it("pr-creation: falls into default path — needs tool calls and file writes", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "pr-creation",
      toolCalls: 4,
      filesModified: 1,
    }))).toBe(true);

    expect(inferSessionSuccess(makeSession({
      taskType: "pr-creation",
      toolCalls: 4,
      filesModified: 0,
    }))).toBe(false);
  });
});

// ─── Boundary conditions ──────────────────────────────────────────────────────

describe("inferSessionSuccess — boundary values", () => {
  it("toolCalls exactly 3 (>2) satisfies the threshold", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "planning",
      toolCalls: 3,
      result: "A longer result that exceeds twenty characters.",
    }))).toBe(true);
  });

  it("toolCalls exactly 2 (≤2) fails the threshold", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "planning",
      toolCalls: 2,
      result: "A longer result that exceeds twenty characters.",
    }))).toBe(false);
  });

  it("result exactly 21 chars passes the >20 check", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "planning",
      toolCalls: 5,
      result: "123456789012345678901",  // 21 chars
    }))).toBe(true);
  });

  it("result exactly 20 chars fails the >20 check", () => {
    expect(inferSessionSuccess(makeSession({
      taskType: "planning",
      toolCalls: 5,
      result: "12345678901234567890",  // 20 chars
    }))).toBe(false);
  });
});
