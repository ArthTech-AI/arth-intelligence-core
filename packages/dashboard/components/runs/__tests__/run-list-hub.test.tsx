/**
 * run-list-hub.test.tsx — Tests for RunListHub (Add 3).
 *
 * - Empty state renders correctly
 * - Cross-project data renders project name column
 * - Status pill renders for each run
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { RunListHub } from "../run-list-hub";
import type { HubRunRow } from "../run-list-hub";

// Mock next/link
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode; [key: string]: unknown }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

afterEach(() => {
  cleanup();
});

const mockRuns: HubRunRow[] = [
  {
    id: "run_aaaabbbbcccc1111",
    goal: "Build auth flow",
    status: "completed",
    startedAt: "2026-05-10T10:00:00Z",
    endedAt: "2026-05-10T10:30:00Z",
    costUsd: 1.234,
    currentPhase: "ship",
    projectName: "acme-app",
    projectId: "proj-acme-app",
  },
  {
    id: "run_aaaabbbbcccc2222",
    goal: "Add orchestrate tab",
    status: "running",
    startedAt: "2026-05-10T11:00:00Z",
    endedAt: null,
    costUsd: 0.5,
    currentPhase: "implement",
    projectName: "arth",
    projectId: "proj-arth",
  },
];

describe("RunListHub", () => {
  it("renders empty state when no runs", () => {
    render(<RunListHub runs={[]} />);
    expect(screen.getByTestId("run-list-hub-empty")).toBeTruthy();
    expect(screen.getByText(/Start a mission from any project/i)).toBeTruthy();
  });

  it("renders run list with project name column", () => {
    render(<RunListHub runs={mockRuns} />);
    expect(screen.getByTestId("run-list-hub")).toBeTruthy();
    expect(screen.getByText("acme-app")).toBeTruthy();
    expect(screen.getByText("arth")).toBeTruthy();
  });

  it("renders run ID truncated to 8 chars", () => {
    render(<RunListHub runs={mockRuns} />);
    // Each run row has truncated id
    const idLinks = screen.getAllByRole("link").filter((el) =>
      el.textContent?.includes("run_aaaa")
    );
    expect(idLinks.length).toBeGreaterThan(0);
  });

  it("renders status pills for each run", () => {
    render(<RunListHub runs={mockRuns} />);
    expect(screen.getByLabelText("Mission status: completed")).toBeTruthy();
    expect(screen.getByLabelText("Mission status: running")).toBeTruthy();
  });

  it("links project name to /project/[id]", () => {
    render(<RunListHub runs={mockRuns} />);
    const projectLink = screen.getByLabelText("Go to project acme-app");
    expect(projectLink.getAttribute("href")).toBe("/project/proj-acme-app");
  });

  it("links run ID to /runs/[runId]", () => {
    render(<RunListHub runs={mockRuns} />);
    // Both runs share the same 8-char prefix — use getAllByLabelText and check hrefs
    const runLinks = screen.getAllByLabelText("View mission run_aaaa");
    const hrefs = runLinks.map((el) => el.getAttribute("href"));
    expect(hrefs).toContain(`/runs/${encodeURIComponent("run_aaaabbbbcccc1111")}`);
    expect(hrefs).toContain(`/runs/${encodeURIComponent("run_aaaabbbbcccc2222")}`);
  });

  it("renders cost with canonical formatCost output", () => {
    render(<RunListHub runs={mockRuns} />);
    // formatCost(1.234) → "$1.23" (≥$1 uses 2dp+thousands), formatCost(0.5) → "$0.50"
    expect(screen.getByText("$1.23")).toBeTruthy();
    expect(screen.getByText("$0.50")).toBeTruthy();
  });

  it("renders the table header with Project column", () => {
    render(<RunListHub runs={mockRuns} />);
    expect(screen.getByText("Project")).toBeTruthy();
    expect(screen.getByText("Mission ID")).toBeTruthy();
    expect(screen.getByText("Status")).toBeTruthy();
    expect(screen.getByText("Goal")).toBeTruthy();
  });
});
