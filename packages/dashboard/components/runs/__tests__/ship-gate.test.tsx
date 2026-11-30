/**
 * ship-gate.test.tsx
 *
 * Tests for ShipGate:
 * - AD-7: always rendered even with bypassPermissions=true
 * - EC-D: re-renders after failure (alreadyConfirmed=false)
 * - EC-H: 423-aware (cancel greyed with shipGateLocked)
 * - EC-4: qaSkipped=true renders amber badge; qaSkipped=false/omitted hides badge
 * - No role=dialog
 * - Confirm / Abort submit correct endpoints
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { ShipGate } from "../ship-gate";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ─── DS-3: auto-scroll ───────────────────────────────────────────────────────

describe("ShipGate DS-3 auto-scroll", () => {
  it("scrolls into view when arth:run:blocking-event fires with type=ship_confirmation", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        confirmUrl={() => "/api/test/confirm-ship"}
      />
    );

    const gate = screen.getByTestId("ship-gate");
    const scrollMock = vi.fn();
    Object.defineProperty(gate, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "ship_confirmation" },
      })
    );

    expect(scrollMock).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
  });

  it("does NOT scroll for unrelated event types", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        confirmUrl={() => "/api/test/confirm-ship"}
      />
    );

    const gate = screen.getByTestId("ship-gate");
    const scrollMock = vi.fn();
    Object.defineProperty(gate, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "redteam_verdict" },
      })
    );

    expect(scrollMock).not.toHaveBeenCalled();
  });
});

describe("ShipGate", () => {
  // ─── AD-7: always rendered ─────────────────────────────────────────────────

  it("AD-7: renders even when bypassPermissions=true", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        bypassPermissions={true}
      />
    );
    expect(screen.getByTestId("ship-gate")).toBeTruthy();
    expect(screen.getByText(/bypass_permissions=true/i)).toBeTruthy();
  });

  it("renders ship gate without bypass flag", () => {
    render(<ShipGate runId="run-1" phaseId="phase-ship" />);
    expect(screen.getByTestId("ship-gate")).toBeTruthy();
  });

  // ─── No role=dialog ────────────────────────────────────────────────────────

  it("does NOT have role=dialog", () => {
    render(<ShipGate runId="run-1" phaseId="phase-ship" />);
    expect(document.querySelectorAll("[role='dialog']")).toHaveLength(0);
  });

  // ─── EC-D: re-renders after failure ───────────────────────────────────────

  it("EC-D: shows failure message when failureMessage is set", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        failureMessage="git push failed: branch protection"
      />
    );
    expect(screen.getByText(/Previous ship attempt failed/i)).toBeTruthy();
    expect(screen.getByText("git push failed: branch protection")).toBeTruthy();
  });

  it("EC-D: confirm button enabled (alreadyConfirmed=false) after failure reset", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        alreadyConfirmed={false}
        failureMessage="push failed"
      />
    );
    const btn = screen.getByTestId("btn-confirm-ship");
    expect(btn).not.toBeDisabled();
  });

  // ─── EC-H: ship gate locked (423) ─────────────────────────────────────────

  it("EC-H: both buttons disabled when shipGateLocked=true", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        shipGateLocked={true}
      />
    );
    expect(screen.getByTestId("btn-confirm-ship")).toBeDisabled();
    expect(screen.getByTestId("btn-abort-ship")).toBeDisabled();
  });

  it("EC-H: shows locked warning message", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        shipGateLocked={true}
      />
    );
    expect(screen.getByText(/git push is currently in progress/i)).toBeTruthy();
  });

  // ─── DS-7: confirm button label ───────────────────────────────────────────

  it("DS-7: confirm button shows 'Confirm push to remote/branch'", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        shipSummary={{
          branch: "feat/my-branch",
          commitCount: 3,
          targetRemote: "origin",
          action: "push",
        }}
      />
    );
    expect(screen.getByText(/Confirm push to origin\/feat\/my-branch/i)).toBeTruthy();
  });

  // ─── Confirm submit ────────────────────────────────────────────────────────

  it("submits confirm to correct endpoint and shows confirmed state", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ gate: "ship_confirmed" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <ShipGate
        runId="run-42"
        phaseId="phase-ship-42"
        confirmUrl={() => "/api/test/confirm-ship"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-confirm-ship"));
    await waitFor(() =>
      expect(screen.getByTestId("ship-gate-confirmed")).toBeTruthy()
    );
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/test/confirm-ship",
      expect.objectContaining({ method: "POST" })
    );
  });

  // ─── EC-4: qaSkipped badge ────────────────────────────────────────────────

  it("EC-4: renders amber qa_skipped badge when qaSkipped=true", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        qaSkipped={true}
      />
    );
    const badge = screen.getByTestId("qa-skipped-badge");
    expect(badge).toBeTruthy();
    expect(badge).toHaveAttribute("aria-label", "QA was skipped — review carefully before shipping");
    expect(badge.textContent).toMatch(/QA skipped/i);
  });

  it("EC-4: does NOT render qa_skipped badge when qaSkipped=false", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        qaSkipped={false}
      />
    );
    expect(screen.queryByTestId("qa-skipped-badge")).toBeNull();
  });

  it("EC-4: does NOT render qa_skipped badge when qaSkipped is omitted", () => {
    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
      />
    );
    expect(screen.queryByTestId("qa-skipped-badge")).toBeNull();
  });

  // ─── Abort submit ─────────────────────────────────────────────────────────

  it("submits abort and shows aborted state", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ gate: "ship_aborted" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <ShipGate
        runId="run-1"
        phaseId="phase-ship"
        confirmUrl={() => "/api/test/confirm-ship"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-abort-ship"));
    await waitFor(() =>
      expect(screen.getByTestId("ship-gate-aborted")).toBeTruthy()
    );
  });
});
