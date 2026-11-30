/**
 * control-bar.test.tsx
 *
 * Tests for ControlBar:
 * - Shows correct buttons by run status
 * - EC-H: Cancel greyed when shipGateLocked
 * - Pause / Resume call correct endpoints
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { ControlBar } from "../control-bar";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ runId: "run-1", status: "paused" }),
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ControlBar", () => {
  it("shows Pause button for running status", () => {
    render(<ControlBar runId="run-1" runStatus="running" />);
    expect(screen.getByTestId("btn-pause")).toBeTruthy();
  });

  it("shows Resume button for paused status", () => {
    render(<ControlBar runId="run-1" runStatus="paused" />);
    expect(screen.getByTestId("btn-resume")).toBeTruthy();
  });

  it("shows Cancel button for running status", () => {
    render(<ControlBar runId="run-1" runStatus="running" />);
    expect(screen.getByTestId("btn-cancel")).toBeTruthy();
  });

  it("shows Inject button for running status", () => {
    render(<ControlBar runId="run-1" runStatus="running" />);
    expect(screen.getByTestId("btn-inject")).toBeTruthy();
  });

  it("shows Replan button for active statuses", () => {
    render(<ControlBar runId="run-1" runStatus="running" />);
    expect(screen.getByTestId("btn-replan")).toBeTruthy();
  });

  // ─── EC-H: ship gate locked ───────────────────────────────────────────────

  it("EC-H: Cancel is disabled when shipGateLocked=true", () => {
    render(
      <ControlBar runId="run-1" runStatus="running" shipGateLocked={true} />
    );
    expect(screen.getByTestId("btn-cancel")).toBeDisabled();
  });

  it("EC-H: Cancel has a tooltip when shipGateLocked", () => {
    render(
      <ControlBar runId="run-1" runStatus="running" shipGateLocked={true} />
    );
    const btn = screen.getByTestId("btn-cancel");
    expect(btn.getAttribute("title")).toContain("git push");
  });

  // ─── Pause call ────────────────────────────────────────────────────────────

  it("POSTs to pause URL on Pause click", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ status: "paused" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <ControlBar
        runId="run-42"
        runStatus="running"
        pauseUrl={() => "/api/test/pause"}
      />
    );
    fireEvent.click(screen.getByTestId("btn-pause"));

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/test/pause",
        expect.objectContaining({ method: "POST" })
      )
    );
  });

  // ─── Inject toggle ────────────────────────────────────────────────────────

  it("toggling Inject shows InjectInput component", () => {
    render(<ControlBar runId="run-1" runStatus="running" />);
    fireEvent.click(screen.getByTestId("btn-inject"));
    expect(screen.getByTestId("inject-input")).toBeTruthy();
  });

  // ─── Replan callback ─────────────────────────────────────────────────────

  it("calls onReplan when Replan is clicked", () => {
    const onReplan = vi.fn();
    render(<ControlBar runId="run-1" runStatus="running" onReplan={onReplan} />);
    fireEvent.click(screen.getByTestId("btn-replan"));
    expect(onReplan).toHaveBeenCalled();
  });

  // ─── Terminal status: no controls ─────────────────────────────────────────

  it("returns null for terminal status (completed)", () => {
    const { container } = render(<ControlBar runId="run-1" runStatus="completed" />);
    expect(container.firstChild).toBeNull();
  });
});
