/**
 * phase-progress.test.tsx
 *
 * Tests for PhaseProgress:
 * - Renders phase names with correct display labels (DS-10)
 * - Click-to-expand behavior
 * - Status badges shown
 * - Empty state
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { PhaseProgress } from "../phase-progress";
import type { PhaseRow } from "../phase-progress";

afterEach(() => {
  cleanup();
});

const SAMPLE_PHASES: PhaseRow[] = [
  { id: "p-1", phase: "planning", phaseIdx: 0, status: "completed" },
  { id: "p-2", phase: "implement", phaseIdx: 1, status: "running" },
  { id: "p-3", phase: "qa", phaseIdx: 2, status: "pending" },
  { id: "p-4", phase: "review_pr", phaseIdx: 3, status: "pending" },
  { id: "p-5", phase: "ship", phaseIdx: 4, status: "pending" },
];

describe("PhaseProgress", () => {
  it("renders empty state when no phases", () => {
    render(<PhaseProgress phases={[]} />);
    expect(screen.getByText(/Phases will appear here/i)).toBeTruthy();
  });

  it("DS-10: renders plan label as 'Plan' not 'planning'", () => {
    render(<PhaseProgress phases={SAMPLE_PHASES} />);
    expect(screen.getByTestId("phase-item-planning")).toBeTruthy();
    expect(screen.getByLabelText(/Plan phase/i)).toBeTruthy();
  });

  it("DS-10: renders implement label as 'Build'", () => {
    render(<PhaseProgress phases={SAMPLE_PHASES} />);
    expect(screen.getByLabelText(/Build phase/i)).toBeTruthy();
  });

  it("DS-10: renders qa label as 'Test'", () => {
    render(<PhaseProgress phases={SAMPLE_PHASES} />);
    expect(screen.getByLabelText(/Test phase/i)).toBeTruthy();
  });

  it("DS-10: renders review_pr label as 'Review'", () => {
    render(<PhaseProgress phases={SAMPLE_PHASES} />);
    expect(screen.getByLabelText(/Review phase/i)).toBeTruthy();
  });

  it("DS-10: renders ship label as 'Ship'", () => {
    render(<PhaseProgress phases={SAMPLE_PHASES} />);
    expect(screen.getByLabelText(/Ship phase/i)).toBeTruthy();
  });

  it("shows gate badge for phase with gate_type=plan_approval requested", () => {
    const phases: PhaseRow[] = [
      { id: "p-1", phase: "planning", phaseIdx: 0, status: "awaiting_gate", gateType: "plan_approval", gateState: "requested" },
    ];
    render(<PhaseProgress phases={phases} />);
    expect(screen.getByText("Needs approval")).toBeTruthy();
  });

  it("click expands phase and shows summary", () => {
    const phases: PhaseRow[] = [
      { id: "p-1", phase: "planning", phaseIdx: 0, status: "completed", summary: "Plan created with 5 phases" },
    ];
    render(<PhaseProgress phases={phases} />);
    const btn = screen.getByTestId("phase-item-planning");
    fireEvent.click(btn);
    expect(screen.getByText("Plan created with 5 phases")).toBeTruthy();
  });

  it("click twice collapses expanded phase", () => {
    const phases: PhaseRow[] = [
      { id: "p-1", phase: "planning", phaseIdx: 0, status: "completed", summary: "Summary text" },
    ];
    render(<PhaseProgress phases={phases} />);
    const btn = screen.getByTestId("phase-item-planning");
    fireEvent.click(btn); // expand
    fireEvent.click(btn); // collapse
    expect(screen.queryByText("Summary text")).toBeNull();
  });

  it("calls onPhaseClick when provided", () => {
    const onPhaseClick = vi.fn();
    render(
      <PhaseProgress
        phases={SAMPLE_PHASES}
        onPhaseClick={onPhaseClick}
      />
    );
    fireEvent.click(screen.getByTestId("phase-item-planning"));
    expect(onPhaseClick).toHaveBeenCalledWith("p-1");
  });

  it("has role=list and role=listitem for accessibility", () => {
    render(<PhaseProgress phases={SAMPLE_PHASES} />);
    expect(screen.getByRole("list")).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(5);
  });

  // ── Issue #92: session deep-link ──────────────────────────────────────────

  it("#92: expanded phase with sessionId renders 'View session' link", () => {
    const phases: PhaseRow[] = [
      { id: "p-1", phase: "planning", phaseIdx: 0, status: "completed", sessionId: "sess-abc123" },
    ];
    render(<PhaseProgress phases={phases} />);
    // Expand the row
    fireEvent.click(screen.getByTestId("phase-item-planning"));
    const link = screen.getByTestId("phase-session-link-p-1");
    expect(link).toBeTruthy();
    expect(link.getAttribute("href")).toBe("/sessions/sess-abc123");
  });

  it("#92: expanded phase without sessionId does NOT render session link", () => {
    const phases: PhaseRow[] = [
      { id: "p-1", phase: "planning", phaseIdx: 0, status: "completed", summary: "Plan complete", sessionId: null },
    ];
    render(<PhaseProgress phases={phases} />);
    fireEvent.click(screen.getByTestId("phase-item-planning"));
    expect(screen.queryByTestId("phase-session-link-p-1")).toBeNull();
  });

  it("#92: session link has correct /sessions/{sessionId} href", () => {
    const sessionId = "sess-deadbeef";
    const phases: PhaseRow[] = [
      { id: "p-2", phase: "implement", phaseIdx: 1, status: "completed", sessionId },
    ];
    render(<PhaseProgress phases={phases} />);
    fireEvent.click(screen.getByTestId("phase-item-implement"));
    const link = screen.getByTestId("phase-session-link-p-2");
    expect(link.getAttribute("href")).toBe(`/sessions/${sessionId}`);
  });
});
