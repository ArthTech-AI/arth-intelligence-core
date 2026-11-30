/**
 * plan-gate.test.tsx
 *
 * Tests for PlanGate:
 * - HIGH #3: DS-3 auto-scroll via arth:run:blocking-event
 * - US-7: flag picker renders with registry + presentPhases
 * - Approve/Reject submit correct endpoints
 * - No role=dialog
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { PlanGate } from "../plan-gate";
import type { PhaseFlagRegistry } from "../flag-picker";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ─── DS-3: auto-scroll ────────────────────────────────────────────────────────

describe("PlanGate DS-3 auto-scroll", () => {
  it("scrolls into view when arth:run:blocking-event fires with type=plan_approval", () => {
    render(
      <PlanGate
        runId="run-1"
        phaseId="ph-plan"
        approveUrl={() => "/api/test/approve"}
      />
    );

    const gate = screen.getByTestId("plan-gate");
    const scrollMock = vi.fn();
    Object.defineProperty(gate, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "plan_approval" },
      })
    );

    expect(scrollMock).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
  });

  it("does NOT scroll for irrelevant event types", () => {
    render(
      <PlanGate
        runId="run-1"
        phaseId="ph-plan"
        approveUrl={() => "/api/test/approve"}
      />
    );

    const gate = screen.getByTestId("plan-gate");
    const scrollMock = vi.fn();
    Object.defineProperty(gate, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "ship_confirmation" },
      })
    );

    expect(scrollMock).not.toHaveBeenCalled();
  });
});

// ─── US-7: flag picker reachability ──────────────────────────────────────────

describe("PlanGate US-7 flag picker", () => {
  it("renders FlagPicker when flagRegistry and presentPhases are provided", () => {
    const registry: PhaseFlagRegistry[] = [
      {
        phase: "implement" as import("../run-tokens").DbPhase,
        flags: [
          { name: "--frontend-only", description: "Only run frontend phases", type: "boolean" },
          { name: "--backend-only", description: "Only run backend phases", type: "boolean" },
        ],
      },
    ];

    render(
      <PlanGate
        runId="run-1"
        phaseId="ph-plan"
        flagRegistry={registry}
        presentPhases={["implement" as import("../run-tokens").DbPhase]}
        approveUrl={() => "/api/test/approve"}
      />
    );

    // FlagPicker renders the phase flags section
    expect(screen.getByText(/Phase flags/i)).toBeTruthy();
  });

  it("does NOT render FlagPicker when flagRegistry is empty", () => {
    render(
      <PlanGate
        runId="run-1"
        phaseId="ph-plan"
        flagRegistry={[]}
        presentPhases={["implement" as import("../run-tokens").DbPhase]}
        approveUrl={() => "/api/test/approve"}
      />
    );

    expect(screen.queryByText(/Phase flags/i)).toBeNull();
  });
});

// ─── No role=dialog ───────────────────────────────────────────────────────────

describe("PlanGate accessibility", () => {
  it("does NOT have role=dialog", () => {
    render(<PlanGate runId="run-1" phaseId="ph-plan" />);
    expect(document.querySelectorAll("[role='dialog']")).toHaveLength(0);
  });
});

// ─── Submit ───────────────────────────────────────────────────────────────────

describe("PlanGate submit", () => {
  it("submits approve and shows approved state", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ phaseId: "ph-plan", gate: "plan_approved" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <PlanGate
        runId="run-42"
        phaseId="ph-plan"
        approveUrl={() => "/api/test/approve"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-approve-plan"));
    await waitFor(() => expect(screen.getByTestId("plan-gate-approved")).toBeTruthy());
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/test/approve",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("submits replan and shows rejected state", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ phaseId: "ph-plan", gate: "plan_rejected" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <PlanGate
        runId="run-42"
        phaseId="ph-plan"
        approveUrl={() => "/api/test/approve"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-replan-from-gate"));
    await waitFor(() => expect(screen.getByTestId("plan-gate-rejected")).toBeTruthy());
  });
});
