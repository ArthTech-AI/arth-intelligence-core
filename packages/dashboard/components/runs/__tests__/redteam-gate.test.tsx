/**
 * redteam-gate.test.tsx
 *
 * Tests for RedTeamGate:
 * - HIGH #3: DS-3 auto-scroll via arth:run:blocking-event
 * - HIGH #5: two-step confirmation for abort and override
 * - Fix all: single click (no confirmation needed)
 * - Override blocked when CRITICAL findings exist (criticalOpen > 0)
 * - Resolved state rendering
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { RedTeamGate, type RedTeamFinding } from "../redteam-gate";

const mockFetch = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", mockFetch);
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ phase_id: "ph-1", action: "fix_all", status: "ok" }),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const LOW_FINDING: RedTeamFinding = {
  id: "f1",
  title: "Low severity finding",
  description: "A low-priority issue",
  severity: "LOW",
  disposition: "OPEN",
};

const CRITICAL_FINDING: RedTeamFinding = {
  id: "f2",
  title: "Critical security hole",
  description: "A critical issue",
  severity: "CRITICAL",
  disposition: "OPEN",
};

const HIGH_FINDING: RedTeamFinding = {
  id: "f3",
  title: "High severity finding",
  description: "A high-priority issue",
  severity: "HIGH",
  disposition: "OPEN",
};

// ─── DS-3: auto-scroll ────────────────────────────────────────────────────────

describe("RedTeamGate DS-3 auto-scroll", () => {
  it("scrolls into view when arth:run:blocking-event fires with type=redteam_verdict", () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=fix_all"}
      />
    );

    const gate = screen.getByTestId("redteam-gate");
    const scrollMock = vi.fn();
    Object.defineProperty(gate, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "redteam_verdict" },
      })
    );

    expect(scrollMock).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
  });

  it("does NOT scroll when event type is different (e.g. plan_approval)", () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=fix_all"}
      />
    );

    const gate = screen.getByTestId("redteam-gate");
    const scrollMock = vi.fn();
    Object.defineProperty(gate, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "plan_approval" },
      })
    );

    expect(scrollMock).not.toHaveBeenCalled();
  });
});

// ─── HIGH #5: two-step confirmation ──────────────────────────────────────────

describe("RedTeamGate HIGH #5 two-step confirmation", () => {
  it("Fix all fires immediately on first click (no confirmation needed)", async () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=fix_all"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-fix-all"));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/test/redteam-action?action=fix_all",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("Abort requires two clicks — first shows confirmation, second fires", async () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=abort"}
      />
    );

    // First click: show confirmation UI
    fireEvent.click(screen.getByTestId("btn-abort-run"));

    // Confirmation prompt visible — fetch NOT yet called
    expect(mockFetch).not.toHaveBeenCalled();
    expect(screen.getByTestId("btn-abort-confirm")).toBeTruthy();
    expect(screen.getByTestId("btn-abort-cancel")).toBeTruthy();
    expect(screen.getByText(/Abort run\?/i)).toBeTruthy();

    // Second click: actually fires
    fireEvent.click(screen.getByTestId("btn-abort-confirm"));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
  });

  it("Abort cancel dismisses the confirmation without firing", () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=abort"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-abort-run"));
    expect(screen.getByTestId("btn-abort-cancel")).toBeTruthy();

    fireEvent.click(screen.getByTestId("btn-abort-cancel"));

    // Back to original — original abort button visible, confirm not
    expect(screen.getByTestId("btn-abort-run")).toBeTruthy();
    expect(screen.queryByTestId("btn-abort-confirm")).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("Override requires two clicks — first shows confirmation, second fires", async () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=override"}
      />
    );

    // First click: show confirmation UI
    fireEvent.click(screen.getByTestId("btn-override-risks"));

    expect(mockFetch).not.toHaveBeenCalled();
    expect(screen.getByTestId("btn-override-confirm")).toBeTruthy();
    expect(screen.getByTestId("btn-override-cancel")).toBeTruthy();

    // Second click: fires
    fireEvent.click(screen.getByTestId("btn-override-confirm"));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
  });

  it("Override button is disabled when CRITICAL findings are open", () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[CRITICAL_FINDING, LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=override"}
      />
    );

    const overrideBtn = screen.getByTestId("btn-override-risks");
    expect(overrideBtn).toBeDisabled();
  });

  it("Override button enabled when no CRITICAL findings", () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[HIGH_FINDING, LOW_FINDING]}
        actionUrl={() => "/api/test/redteam-action?action=override"}
      />
    );

    const overrideBtn = screen.getByTestId("btn-override-risks");
    expect(overrideBtn).not.toBeDisabled();
  });
});

// ─── Resolved state ───────────────────────────────────────────────────────────

describe("RedTeamGate resolved state", () => {
  it("shows resolved state for fix_all", () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[]}
        resolved={true}
        resolvedAction="fix_all"
        actionUrl={() => "/api/test/redteam-action?action=fix_all"}
      />
    );
    expect(screen.getByTestId("redteam-gate-resolved")).toBeTruthy();
    expect(screen.getByText(/Fixing all findings/i)).toBeTruthy();
  });

  it("shows resolved state for abort", () => {
    render(
      <RedTeamGate
        runId="run-1"
        phaseId="ph-1"
        findings={[]}
        resolved={true}
        resolvedAction="abort"
        actionUrl={() => "/api/test/redteam-action?action=abort"}
      />
    );
    expect(screen.getByText(/Run aborted/i)).toBeTruthy();
  });
});
