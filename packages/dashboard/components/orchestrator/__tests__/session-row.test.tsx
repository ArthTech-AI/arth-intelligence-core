/**
 * session-row.test.tsx — tests for the SessionRow "Part of run" pill (#92).
 *
 * Covers:
 * - SessionRow with runId renders "Part of run" pill
 * - SessionRow without runId does NOT render pill
 */

import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { SessionRow } from "../session-row";
import type { SessionSnapshot } from "@/lib/queries";

afterEach(() => {
  cleanup();
});

function makeSession(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    sessionId: "sess-abc123",
    tool: "claude-code",
    status: "completed",
    startTime: new Date().toISOString(),
    elapsedSecs: 120,
    costUsd: 0.05,
    taskType: "implementation",
    summary: "Added a new feature",
    toolCalls: 10,
    filesModified: 3,
    model: "claude-sonnet-4-5",
    workflow: [],
    result: "Done",
    branch: "main",
    subagents: [],
    latestActivity: "",
    phases: [],
    workflowId: "wf-1",
    workflowName: "My workflow",
    merged: false,
    facets: undefined,
    runId: undefined,
    ...overrides,
  };
}

describe("SessionRow — run pill", () => {
  it("renders 'Part of run' pill when runId is provided", () => {
    const session = makeSession();
    render(
      <SessionRow
        session={session}
        index={0}
        total={1}
        runId="run-deadbeef-1234"
      />
    );
    const pill = screen.getByTestId("session-row-run-pill");
    expect(pill).toBeTruthy();
    expect(pill.getAttribute("href")).toContain("run-deadbeef");
  });

  it("does NOT render pill when runId is undefined", () => {
    const session = makeSession();
    render(
      <SessionRow
        session={session}
        index={0}
        total={1}
      />
    );
    expect(screen.queryByTestId("session-row-run-pill")).toBeNull();
  });

  it("does NOT render pill when runId is null", () => {
    const session = makeSession();
    render(
      <SessionRow
        session={session}
        index={0}
        total={1}
        runId={null}
      />
    );
    expect(screen.queryByTestId("session-row-run-pill")).toBeNull();
  });

  it("pill href links to correct run page", () => {
    const session = makeSession();
    const runId = "run-test-1234abcd";
    render(
      <SessionRow
        session={session}
        index={0}
        total={1}
        runId={runId}
      />
    );
    const pill = screen.getByTestId("session-row-run-pill");
    expect(pill.getAttribute("href")).toBe(`/runs/${encodeURIComponent(runId)}`);
  });
});


describe("SessionRow — unknown Codex cost", () => {
  it("renders unknown rather than a free estimate", () => {
    render(<SessionRow session={makeSession({ tool: "codex-cli", costUsd: null })} index={0} total={1} />);
    expect(screen.getByText("Unknown")).toBeTruthy();
    expect(screen.queryByText("<$0.01")).toBeNull();
  });
});
