/**
 * missing-input-card.test.tsx
 *
 * Tests for MissingInputCard (EC-12):
 * - Renders correct copy for skipped upstream phase
 * - Three buttons trigger correct endpoints (mock fetch)
 * - "Provide manually" opens inline textarea, submits inject endpoint with prefix
 * - Cancel requires two-step confirmation (matches redteam-gate pattern)
 * - DS-3: scrollIntoView on arth:run:blocking-event with type=missing_input
 * - Resolved state rendering
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MissingInputCard } from "../missing-input-card";

const mockFetch = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", mockFetch);
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ ok: true }),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ─── Rendering ────────────────────────────────────────────────────────────────

describe("MissingInputCard rendering", () => {
  it("renders the missing input heading", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );
    expect(screen.getByText(/Missing input/i)).toBeTruthy();
  });

  it("renders the correct copy with upstream phase name", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );
    expect(screen.getByText(/needs output from/i)).toBeTruthy();
    expect(screen.getByText("planning")).toBeTruthy();
    expect(screen.getByText("Build")).toBeTruthy();
  });

  it("does NOT have role=dialog (inline, not modal)", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );
    expect(document.querySelectorAll("[role='dialog']")).toHaveLength(0);
  });

  it("has data-testid=missing-input-card", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );
    expect(screen.getByTestId("missing-input-card")).toBeTruthy();
  });

  it("renders all three action buttons", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );
    expect(screen.getByTestId("btn-retry-skipped")).toBeTruthy();
    expect(screen.getByTestId("btn-provide-manually")).toBeTruthy();
    expect(screen.getByTestId("btn-cancel-run")).toBeTruthy();
  });
});

// ─── Retry action ─────────────────────────────────────────────────────────────

describe("MissingInputCard retry action", () => {
  it("POSTs to the replan endpoint on Retry click", async () => {
    render(
      <MissingInputCard
        runId="run-42"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
        replanUrl={() => "/api/test/replan"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-retry-skipped"));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith(
      "/api/test/replan",
      expect.objectContaining({ method: "POST" })
    ));
  });

  it("shows resolved state after successful retry", async () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
        replanUrl={() => "/api/test/replan"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-retry-skipped"));

    await waitFor(() =>
      expect(screen.getByTestId("missing-input-card-resolved")).toBeTruthy()
    );
    expect(screen.getByText(/Retrying skipped phase/i)).toBeTruthy();
  });
});

// ─── Provide manually ─────────────────────────────────────────────────────────

describe("MissingInputCard provide manually", () => {
  it("shows textarea on 'Provide manually' click", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    fireEvent.click(screen.getByTestId("btn-provide-manually"));
    expect(screen.getByTestId("manual-input-textarea")).toBeTruthy();
  });

  it("POSTs to inject endpoint with MANUAL OVERRIDE prefix", async () => {
    render(
      <MissingInputCard
        runId="run-99"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
        injectUrl={() => "/api/test/inject"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-provide-manually"));
    const textarea = screen.getByTestId("manual-input-textarea");
    fireEvent.change(textarea, { target: { value: "Plan output: do the thing" } });
    fireEvent.click(screen.getByTestId("btn-manual-submit"));

    await waitFor(() => {
      const call = mockFetch.mock.calls.find(
        (c) => (c[0] as string).includes("/api/test/inject")
      );
      expect(call).toBeTruthy();
      const body = JSON.parse(call![1].body as string) as { instruction: string };
      expect(body.instruction).toMatch(/^\[MANUAL OVERRIDE FOR planning\]:/);
      expect(body.instruction).toContain("Plan output: do the thing");
    });
  });

  it("hides textarea and shows action buttons again on Cancel", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    fireEvent.click(screen.getByTestId("btn-provide-manually"));
    expect(screen.getByTestId("manual-input-textarea")).toBeTruthy();

    fireEvent.click(screen.getByTestId("btn-manual-cancel"));
    expect(screen.queryByTestId("manual-input-textarea")).toBeNull();
    expect(screen.getByTestId("btn-retry-skipped")).toBeTruthy();
  });

  it("Submit manual input is disabled when textarea is empty", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    fireEvent.click(screen.getByTestId("btn-provide-manually"));
    expect(screen.getByTestId("btn-manual-submit")).toBeDisabled();
  });

  it("shows resolved state after successful manual submit", async () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
        injectUrl={() => "/api/test/inject"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-provide-manually"));
    fireEvent.change(screen.getByTestId("manual-input-textarea"), {
      target: { value: "Some missing data" },
    });
    fireEvent.click(screen.getByTestId("btn-manual-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("missing-input-card-resolved")).toBeTruthy()
    );
    expect(screen.getByText(/Manual input submitted/i)).toBeTruthy();
  });
});

// ─── Cancel — two-step confirmation ───────────────────────────────────────────

describe("MissingInputCard cancel two-step confirmation", () => {
  it("first click shows confirmation UI, does NOT fire fetch", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    fireEvent.click(screen.getByTestId("btn-cancel-run"));

    // Confirmation visible — fetch NOT called
    expect(mockFetch).not.toHaveBeenCalled();
    expect(screen.getByTestId("btn-cancel-confirm")).toBeTruthy();
    expect(screen.getByTestId("btn-cancel-abort")).toBeTruthy();
    expect(screen.getByText(/Cancel this run\?/i)).toBeTruthy();
  });

  it("second click fires POST to cancel endpoint", async () => {
    render(
      <MissingInputCard
        runId="run-77"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
        cancelUrl={() => "/api/test/cancel"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-cancel-run"));
    fireEvent.click(screen.getByTestId("btn-cancel-confirm"));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith(
      "/api/test/cancel",
      expect.objectContaining({ method: "POST" })
    ));
  });

  it("clicking 'Keep run' dismisses confirmation without firing", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    fireEvent.click(screen.getByTestId("btn-cancel-run"));
    expect(screen.getByTestId("btn-cancel-confirm")).toBeTruthy();

    fireEvent.click(screen.getByTestId("btn-cancel-abort"));

    // Back to action buttons, no fetch
    expect(screen.getByTestId("btn-cancel-run")).toBeTruthy();
    expect(screen.queryByTestId("btn-cancel-confirm")).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("shows resolved state after successful cancel", async () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
        cancelUrl={() => "/api/test/cancel"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-cancel-run"));
    fireEvent.click(screen.getByTestId("btn-cancel-confirm"));

    await waitFor(() =>
      expect(screen.getByTestId("missing-input-card-resolved")).toBeTruthy()
    );
    expect(screen.getByText(/Run cancelled/i)).toBeTruthy();
  });
});

// ─── DS-3: auto-scroll on blocking event ──────────────────────────────────────

describe("MissingInputCard DS-3 auto-scroll", () => {
  it("scrolls into view when arth:run:blocking-event fires with type=missing_input", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    const card = screen.getByTestId("missing-input-card");
    const scrollMock = vi.fn();
    Object.defineProperty(card, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "missing_input", phaseId: "ph-2" },
      })
    );

    expect(scrollMock).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" });
  });

  it("does NOT scroll when event type is different (e.g. plan_approval)", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    const card = screen.getByTestId("missing-input-card");
    const scrollMock = vi.fn();
    Object.defineProperty(card, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "plan_approval" },
      })
    );

    expect(scrollMock).not.toHaveBeenCalled();
  });

  it("does NOT scroll when phaseId does not match", () => {
    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
      />
    );

    const card = screen.getByTestId("missing-input-card");
    const scrollMock = vi.fn();
    Object.defineProperty(card, "scrollIntoView", { value: scrollMock, writable: true });

    window.dispatchEvent(
      new CustomEvent("arth:run:blocking-event", {
        detail: { type: "missing_input", phaseId: "other-phase" },
      })
    );

    expect(scrollMock).not.toHaveBeenCalled();
  });
});

// ─── Error handling ───────────────────────────────────────────────────────────

describe("MissingInputCard error handling", () => {
  it("shows error message when retry fails", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ message: "Server error" }),
    });

    render(
      <MissingInputCard
        runId="run-1"
        phaseId="ph-2"
        phaseName="Build"
        missingFromPhase="planning"
        replanUrl={() => "/api/test/replan"}
      />
    );

    fireEvent.click(screen.getByTestId("btn-retry-skipped"));

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByText(/Server error/i)).toBeTruthy();
  });
});
