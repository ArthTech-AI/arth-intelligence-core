/**
 * story-stream.test.tsx
 *
 * Tests for StoryStream + aggregate():
 * - 3 consecutive Read events with same groupKey → single tool_group item
 * - tool_use + matching tool_result → single tool item with status="done"
 * - tool_use without result → status="running"
 * - agent_spawned + 2 subsequent tool_use → nested children (or siblings in v1)
 * - phase_report renders all stat fields
 * - Resync: same events delivered twice → no duplicate items
 * - Renders events sorted by seq even if delivered out of order
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { aggregate } from "../story-stream";
import { StoryStream } from "../story-stream";
import type { RunEvent } from "@arth/engine";
import type { RunDetailPhase } from "../run-detail";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(window, "addEventListener").mockImplementation(() => {});
  vi.spyOn(window, "removeEventListener").mockImplementation(() => {});
});

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const RUN_ID = "run-test-1";
const PHASE_ID = "phase-test-1";

function makeBase(seq: number, type: string): Pick<RunEvent, "runId" | "seq" | "at"> & { type: string } {
  return {
    type,
    runId: RUN_ID,
    seq,
    at: new Date(Date.UTC(2025, 0, 1, 0, 0, seq)).toISOString(),
  };
}

function makeToolUseEvent(
  seq: number,
  toolUseId: string,
  toolName: string,
  groupKey: string | null = null
): RunEvent {
  return {
    ...makeBase(seq, "run.assistant.tool_use"),
    phaseId: PHASE_ID,
    toolUseId,
    toolName,
    inputSummary: `${toolName}: file-${seq}.py`,
    groupKey,
  } as RunEvent;
}

function makeToolResultEvent(
  seq: number,
  toolUseId: string,
  ok: boolean,
  resultPreview: string | null = null
): RunEvent {
  return {
    ...makeBase(seq, "run.assistant.tool_result"),
    phaseId: PHASE_ID,
    toolUseId,
    ok,
    resultPreview,
  } as RunEvent;
}

function makeTextEvent(seq: number, text: string): RunEvent {
  return {
    ...makeBase(seq, "run.assistant.text"),
    phaseId: PHASE_ID,
    text,
  } as RunEvent;
}

function makeAgentSpawnedEvent(seq: number, toolUseId: string): RunEvent {
  return {
    ...makeBase(seq, "run.agent.spawned"),
    phaseId: PHASE_ID,
    toolUseId,
    subagentType: "general-purpose",
    taskDescription: "Fix the failing test",
  } as RunEvent;
}

function makePhaseReportEvent(seq: number): RunEvent {
  return {
    ...makeBase(seq, "run.phase.report"),
    phaseId: PHASE_ID,
    phase: "implement",
    report: {
      durationSecs: 120,
      filesWritten: ["src/main.py", "src/utils.py"],
      filesRead: 5,
      bashCommands: 3,
      agentsSpawned: [{ subagentType: "general-purpose", description: "Fix tests" }],
      planSummary: "Implemented the feature\nAdded tests",
      testsRun: 10,
      testsFailed: 0,
      prUrl: "https://github.com/org/repo/pull/42",
      commitCount: 2,
      branch: "feat/my-feature",
    },
  } as RunEvent;
}

// ─── Phase fixture ────────────────────────────────────────────────────────────

function makePhase(overrides: Partial<RunDetailPhase> = {}): RunDetailPhase {
  return {
    id: PHASE_ID,
    phase: "implement",
    phaseIdx: 1,
    status: "running",
    ...overrides,
  };
}

// ─── aggregate() unit tests ───────────────────────────────────────────────────

describe("aggregate()", () => {
  it("3 consecutive Read events with same groupKey → single tool_group item", () => {
    const gk = `read-burst-${PHASE_ID}`;
    const events: RunEvent[] = [
      makeToolUseEvent(1, "tu-1", "Read", gk),
      makeToolUseEvent(2, "tu-2", "Read", gk),
      makeToolUseEvent(3, "tu-3", "Read", gk),
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("tool_group");
    if (items[0]!.kind === "tool_group") {
      expect(items[0]!.tools).toHaveLength(3);
    }
  });

  it("tool_use + matching tool_result → single tool item with status=done", () => {
    const events: RunEvent[] = [
      makeToolUseEvent(1, "tu-1", "Write"),
      makeToolResultEvent(2, "tu-1", true, "Written successfully"),
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("tool");
    if (items[0]!.kind === "tool") {
      expect(items[0]!.status).toBe("done");
      expect(items[0]!.result?.ok).toBe(true);
      expect(items[0]!.result?.resultPreview).toBe("Written successfully");
    }
  });

  it("tool_use with failed result → status=error", () => {
    const events: RunEvent[] = [
      makeToolUseEvent(1, "tu-1", "Bash"),
      makeToolResultEvent(2, "tu-1", false, "Error: command not found"),
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("tool");
    if (items[0]!.kind === "tool") {
      expect(items[0]!.status).toBe("error");
    }
  });

  it("tool_use without result → status=running (optimistic)", () => {
    const events: RunEvent[] = [
      makeToolUseEvent(1, "tu-1", "Bash"),
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("tool");
    if (items[0]!.kind === "tool") {
      expect(items[0]!.status).toBe("running");
    }
  });

  it("agent_spawned + 2 subsequent tool_use events → children nested under agent", () => {
    const events: RunEvent[] = [
      makeAgentSpawnedEvent(1, "tu-agent-1"),
      makeToolUseEvent(2, "tu-child-1", "Read"),
      makeToolUseEvent(3, "tu-child-2", "Write"),
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    // Should have 1 agent_spawned item with 2 children (or 3 flat items in v1 flat mode)
    const agentItem = items.find((i) => i.kind === "agent_spawned");
    expect(agentItem).toBeTruthy();
    if (agentItem?.kind === "agent_spawned") {
      // v1: children are nested OR rendered flat — accept both
      const childCount = agentItem.childItems?.length ?? 0;
      // In the current implementation children are nested
      expect(childCount).toBe(2);
    }
  });

  it("phase_report item contains all stat fields", () => {
    const events: RunEvent[] = [makePhaseReportEvent(10)];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("phase_report");
    if (items[0]!.kind === "phase_report") {
      expect(items[0]!.report.filesWritten).toHaveLength(2);
      expect(items[0]!.report.filesRead).toBe(5);
      expect(items[0]!.report.bashCommands).toBe(3);
      expect(items[0]!.report.agentsSpawned).toHaveLength(1);
      expect(items[0]!.report.planSummary).toBe("Implemented the feature\nAdded tests");
      expect(items[0]!.report.testsRun).toBe(10);
      expect(items[0]!.report.testsFailed).toBe(0);
      expect(items[0]!.report.prUrl).toBe("https://github.com/org/repo/pull/42");
      expect(items[0]!.report.commitCount).toBe(2);
      expect(items[0]!.report.branch).toBe("feat/my-feature");
    }
  });

  it("resync: same events delivered twice → no duplicate items", () => {
    const events: RunEvent[] = [
      makeToolUseEvent(1, "tu-1", "Write"),
      makeToolResultEvent(2, "tu-1", true),
      // Duplicate delivery
      makeToolUseEvent(1, "tu-1", "Write"),
      makeToolResultEvent(2, "tu-1", true),
    ];
    // The events array has duplicates by seq, but aggregate dedupes by toolUseId
    const items = aggregate(events, PHASE_ID, RUN_ID);
    const toolItems = items.filter((i) => i.kind === "tool");
    expect(toolItems).toHaveLength(1);
  });

  it("renders events sorted by ts even if delivered out of order", () => {
    const events: RunEvent[] = [
      makeTextEvent(5, "Fifth text"),
      makeTextEvent(1, "First text"),
      makeTextEvent(3, "Third text"),
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    const textItems = items.filter((i) => i.kind === "text");
    expect(textItems).toHaveLength(3);
    // Should be sorted by seq (ascending)
    expect((textItems[0] as { text: string }).text).toBe("First text");
    expect((textItems[1] as { text: string }).text).toBe("Third text");
    expect((textItems[2] as { text: string }).text).toBe("Fifth text");
  });

  it("events from a different phaseId are excluded", () => {
    const events: RunEvent[] = [
      makeTextEvent(1, "From this phase"),
      { ...makeTextEvent(2, "From other phase"), phaseId: "other-phase" } as RunEvent,
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    expect(items).toHaveLength(1);
    expect((items[0] as { text: string }).text).toBe("From this phase");
  });

  it("question events produce question items", () => {
    const events: RunEvent[] = [
      {
        ...makeBase(1, "run.question.opened"),
        phaseId: PHASE_ID,
        questionId: "q-1",
        question: "Which approach?",
        choices: null,
        defaultChoice: null,
        expiresAt: null,
      } as RunEvent,
    ];
    const items = aggregate(events, PHASE_ID, RUN_ID);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("question");
    if (items[0]!.kind === "question") {
      expect(items[0]!.question).toBe("Which approach?");
    }
  });
});

// ─── StoryStream component tests ──────────────────────────────────────────────

describe("StoryStream component", () => {
  it("renders a phase section for each phase", () => {
    const phases: RunDetailPhase[] = [
      makePhase({ id: "p1", phase: "planning", phaseIdx: 0, status: "completed" }),
      makePhase({ id: "p2", phase: "implement", phaseIdx: 1, status: "running" }),
    ];
    render(
      <StoryStream
        phases={phases}
        events={[]}
        currentPhaseId="p2"
        runStatus="running"
        runId={RUN_ID}
      />
    );
    expect(screen.getByTestId("phase-section-p1")).toBeTruthy();
    expect(screen.getByTestId("phase-section-p2")).toBeTruthy();
  });

  it("shows empty state when no phases", () => {
    render(
      <StoryStream
        phases={[]}
        events={[]}
        currentPhaseId={null}
        runStatus="queued"
        runId={RUN_ID}
      />
    );
    expect(screen.getByText(/Waiting for phases/)).toBeTruthy();
  });

  it("renders story items inside the correct phase section", () => {
    const phases: RunDetailPhase[] = [
      makePhase({ id: PHASE_ID, phase: "implement", phaseIdx: 0, status: "running" }),
    ];
    const events: RunEvent[] = [makeTextEvent(1, "Hello from the implement phase")];
    render(
      <StoryStream
        phases={phases}
        events={events}
        currentPhaseId={PHASE_ID}
        runStatus="running"
        runId={RUN_ID}
      />
    );
    expect(screen.getByText("Hello from the implement phase")).toBeTruthy();
  });

  it("renders role=log on the outer container", () => {
    const { container } = render(
      <StoryStream
        phases={[]}
        events={[]}
        currentPhaseId={null}
        runStatus="queued"
        runId={RUN_ID}
      />
    );
    const log = container.querySelector("[role='log']");
    expect(log).toBeTruthy();
  });

  it("has data-testid=story-stream", () => {
    render(
      <StoryStream
        phases={[]}
        events={[]}
        currentPhaseId={null}
        runStatus="queued"
        runId={RUN_ID}
      />
    );
    expect(screen.getByTestId("story-stream")).toBeTruthy();
  });
});
