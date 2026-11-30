/**
 * story-item.test.tsx
 *
 * Tests for StoryItemRenderer (all item kinds):
 * - text renders correctly
 * - tool_group read-burst expand on click
 * - tool card with result preview expand
 * - tool card status=running shows spinner
 * - agent_spawned header + children
 * - question (unanswered) renders AskUserCard
 * - question (answered) renders checkmark + answer
 * - phase_report renders all stat fields
 * - phase_report renders planSummary
 * - phase_report with test failures shows red color
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { StoryItemRenderer } from "../story-item";
import type { StoryItem } from "../story-item";
import type { PhaseReport } from "@arth/engine";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(window, "addEventListener").mockImplementation(() => {});
  vi.spyOn(window, "removeEventListener").mockImplementation(() => {});
});

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const TS = new Date("2025-01-01T00:00:00Z");
const RUN_ID = "run-1";

function makeReport(overrides: Partial<PhaseReport> = {}): PhaseReport {
  return {
    durationSecs: 90,
    filesWritten: ["src/main.py"],
    filesRead: 3,
    bashCommands: 2,
    agentsSpawned: [],
    planSummary: null,
    testsRun: null,
    testsFailed: null,
    prUrl: null,
    commitCount: null,
    branch: null,
    ...overrides,
  };
}

// ─── text ─────────────────────────────────────────────────────────────────────

describe("StoryItemRenderer: text", () => {
  it("renders the text content", () => {
    const item: StoryItem = {
      kind: "text",
      id: "t1",
      ts: TS,
      text: "Hello, world!",
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByText("Hello, world!")).toBeTruthy();
    expect(screen.getByTestId("story-item-text")).toBeTruthy();
  });
});

// ─── tool_group (read-burst) ──────────────────────────────────────────────────

describe("StoryItemRenderer: tool_group", () => {
  it("renders collapsed by default with file count", () => {
    const item: StoryItem = {
      kind: "tool_group",
      id: "tg-1",
      ts: TS,
      groupKey: "read-burst-p1",
      tools: [
        { toolUseId: "tu-1", toolName: "Read", inputSummary: "auth.py", status: "done" },
        { toolUseId: "tu-2", toolName: "Read", inputSummary: "settings.py", status: "done" },
        { toolUseId: "tu-3", toolName: "Read", inputSummary: "models.py", status: "done" },
      ],
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("story-item-tool_group")).toBeTruthy();
    expect(screen.getByText(/Read 3 files/)).toBeTruthy();
    // Expanded content not yet shown
    expect(screen.queryByTestId("tool-group-expanded")).toBeNull();
  });

  it("expands on click to show all file paths", () => {
    const item: StoryItem = {
      kind: "tool_group",
      id: "tg-1",
      ts: TS,
      groupKey: "read-burst-p1",
      tools: [
        { toolUseId: "tu-1", toolName: "Read", inputSummary: "auth.py", status: "done" },
        { toolUseId: "tu-2", toolName: "Read", inputSummary: "settings.py", status: "done" },
      ],
    };
    render(<StoryItemRenderer item={item} />);
    const btn = screen.getByRole("button", { name: /Read burst/i });
    fireEvent.click(btn);
    expect(screen.getByTestId("tool-group-expanded")).toBeTruthy();
    expect(screen.getByText("auth.py")).toBeTruthy();
    expect(screen.getByText("settings.py")).toBeTruthy();
  });
});

// ─── tool ─────────────────────────────────────────────────────────────────────

describe("StoryItemRenderer: tool", () => {
  it("renders tool name and inputSummary", () => {
    const item: StoryItem = {
      kind: "tool",
      id: "tool-1",
      ts: TS,
      toolName: "Write",
      inputSummary: "backend/main.py",
      status: "done",
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("story-item-tool")).toBeTruthy();
    expect(screen.getByText("backend/main.py")).toBeTruthy();
  });

  it("shows spinner/pulse when status=running", () => {
    const item: StoryItem = {
      kind: "tool",
      id: "tool-1",
      ts: TS,
      toolName: "Bash",
      inputSummary: "npm test",
      status: "running",
    };
    const { container } = render(<StoryItemRenderer item={item} />);
    const spinner = container.querySelector("[aria-label='Running']");
    expect(spinner).toBeTruthy();
  });

  it("shows checkmark when status=done", () => {
    const item: StoryItem = {
      kind: "tool",
      id: "tool-1",
      ts: TS,
      toolName: "Write",
      inputSummary: "main.py",
      status: "done",
    };
    const { container } = render(<StoryItemRenderer item={item} />);
    // The checkmark is rendered as "✓" text node
    expect(container.textContent).toContain("✓");
  });

  it("expands result preview on click", () => {
    const item: StoryItem = {
      kind: "tool",
      id: "tool-1",
      ts: TS,
      toolName: "Bash",
      inputSummary: "npm test",
      status: "done",
      result: { ok: true, resultPreview: "All tests passed" },
    };
    render(<StoryItemRenderer item={item} />);
    const expandBtn = screen.getByRole("button", { name: /Toggle result preview/i });
    fireEvent.click(expandBtn);
    expect(screen.getByTestId("tool-result-preview")).toBeTruthy();
    expect(screen.getByText("All tests passed")).toBeTruthy();
  });

  it("shows error result preview inline (not behind expand)", () => {
    const item: StoryItem = {
      kind: "tool",
      id: "tool-1",
      ts: TS,
      toolName: "Bash",
      inputSummary: "npm test",
      status: "error",
      result: { ok: false, resultPreview: "Error: test failed" },
    };
    render(<StoryItemRenderer item={item} />);
    // Error preview should be visible without clicking expand
    expect(screen.getByText("Error: test failed")).toBeTruthy();
  });

  it("Bash tool shows command in code style", () => {
    const item: StoryItem = {
      kind: "tool",
      id: "tool-1",
      ts: TS,
      toolName: "Bash",
      inputSummary: "git commit -m 'fix'",
      status: "running",
    };
    render(<StoryItemRenderer item={item} />);
    // The first line of inputSummary is shown in <code>
    const code = screen.getByText("git commit -m 'fix'");
    expect(code.tagName).toBe("CODE");
  });
});

// ─── agent_spawned ────────────────────────────────────────────────────────────

describe("StoryItemRenderer: agent_spawned", () => {
  it("renders subagentType and taskDescription", () => {
    const item: StoryItem = {
      kind: "agent_spawned",
      id: "agent-1",
      ts: TS,
      subagentType: "frontend",
      taskDescription: "Build the login page",
      toolUseId: "tu-agent-1",
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("story-item-agent_spawned")).toBeTruthy();
    expect(screen.getByText(/frontend agent/i)).toBeTruthy();
    expect(screen.getByText("Build the login page")).toBeTruthy();
  });

  it("renders children when provided", () => {
    const item: StoryItem = {
      kind: "agent_spawned",
      id: "agent-1",
      ts: TS,
      subagentType: "general-purpose",
      taskDescription: "Run tests",
      toolUseId: "tu-agent-1",
      childItems: [
        {
          kind: "tool",
          id: "child-1",
          ts: TS,
          toolName: "Bash",
          inputSummary: "pytest",
          status: "done",
        },
      ],
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("agent-children")).toBeTruthy();
    expect(screen.getByText("pytest")).toBeTruthy();
  });
});

// ─── question ────────────────────────────────────────────────────────────────

describe("StoryItemRenderer: question", () => {
  it("renders unanswered question via AskUserCard", () => {
    const item: StoryItem = {
      kind: "question",
      id: "q-1",
      ts: TS,
      questionId: "q-abc",
      question: "Which database should we use?",
      choices: null,
      answered: false,
      runId: RUN_ID,
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("story-item-question")).toBeTruthy();
    expect(screen.getByText("Which database should we use?")).toBeTruthy();
  });

  it("renders answered question with checkmark and answer text", () => {
    const item: StoryItem = {
      kind: "question",
      id: "q-1",
      ts: TS,
      questionId: "q-abc",
      question: "Which database?",
      choices: null,
      answered: true,
      answeredValue: "PostgreSQL",
      runId: RUN_ID,
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("story-item-question-answered")).toBeTruthy();
    expect(screen.getByText("PostgreSQL")).toBeTruthy();
    // Checkmark rendered
    const { container } = render(<StoryItemRenderer item={item} />);
    expect(container.textContent).toContain("✓");
  });
});

// ─── phase_report ────────────────────────────────────────────────────────────

describe("StoryItemRenderer: phase_report", () => {
  it("renders phase label and duration", () => {
    const item: StoryItem = {
      kind: "phase_report",
      id: "pr-1",
      ts: TS,
      phaseLabel: "Build",
      durationSecs: 90,
      report: makeReport(),
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("story-item-phase_report")).toBeTruthy();
    expect(screen.getByText(/Phase: Build/)).toBeTruthy();
    expect(screen.getByText(/1m 30s/)).toBeTruthy();
  });

  it("renders files written count with expandable list", () => {
    const item: StoryItem = {
      kind: "phase_report",
      id: "pr-1",
      ts: TS,
      phaseLabel: "Build",
      durationSecs: 60,
      report: makeReport({ filesWritten: ["src/main.py", "src/utils.py"], filesRead: 0, bashCommands: 0 }),
    };
    render(<StoryItemRenderer item={item} />);
    // Expand files list
    const expandBtn = screen.getByRole("button", { name: /Toggle files list/i });
    fireEvent.click(expandBtn);
    expect(screen.getByTestId("phase-report-files")).toBeTruthy();
    expect(screen.getByText("src/main.py")).toBeTruthy();
    expect(screen.getByText("src/utils.py")).toBeTruthy();
  });

  it("renders planSummary when present", () => {
    const item: StoryItem = {
      kind: "phase_report",
      id: "pr-1",
      ts: TS,
      phaseLabel: "Plan",
      durationSecs: 30,
      report: makeReport({ planSummary: "## Summary\nBuilt the auth module" }),
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("phase-report-plan-summary")).toBeTruthy();
    expect(screen.getByText(/Built the auth module/)).toBeTruthy();
  });

  it("renders test results with passing count in green", () => {
    const item: StoryItem = {
      kind: "phase_report",
      id: "pr-1",
      ts: TS,
      phaseLabel: "Test",
      durationSecs: 45,
      report: makeReport({ testsRun: 20, testsFailed: 0 }),
    };
    render(<StoryItemRenderer item={item} />);
    const testEl = screen.getByTestId("phase-report-tests");
    expect(testEl).toBeTruthy();
    expect(testEl.textContent).toContain("20 run");
    expect(testEl.textContent).toContain("0 failed");
    // Passing = emerald color
    expect(testEl.className).toContain("emerald");
  });

  it("renders test results with failures in red", () => {
    const item: StoryItem = {
      kind: "phase_report",
      id: "pr-1",
      ts: TS,
      phaseLabel: "Test",
      durationSecs: 45,
      report: makeReport({ testsRun: 20, testsFailed: 3 }),
    };
    render(<StoryItemRenderer item={item} />);
    const testEl = screen.getByTestId("phase-report-tests");
    expect(testEl.className).toContain("red");
    expect(testEl.textContent).toContain("3 failed");
  });

  it("renders PR URL when present", () => {
    const item: StoryItem = {
      kind: "phase_report",
      id: "pr-1",
      ts: TS,
      phaseLabel: "Ship",
      durationSecs: 15,
      report: makeReport({ prUrl: "https://github.com/org/repo/pull/99" }),
    };
    render(<StoryItemRenderer item={item} />);
    const link = screen.getByTestId("phase-report-pr-url");
    expect(link).toBeTruthy();
    expect((link as HTMLAnchorElement).href).toContain("pull/99");
  });

  it("renders agents spawned list", () => {
    const item: StoryItem = {
      kind: "phase_report",
      id: "pr-1",
      ts: TS,
      phaseLabel: "Build",
      durationSecs: 120,
      report: makeReport({
        agentsSpawned: [
          { subagentType: "frontend", description: "Build the UI" },
          { subagentType: "backend", description: "Build the API" },
        ],
      }),
    };
    render(<StoryItemRenderer item={item} />);
    expect(screen.getByTestId("phase-report-agents")).toBeTruthy();
    expect(screen.getByText("frontend")).toBeTruthy();
    expect(screen.getByText("backend")).toBeTruthy();
  });
});
