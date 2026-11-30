/**
 * extra-check-menu.test.tsx
 *
 * Tests for ExtraCheckMenu:
 * - DS-15: 501 response surfaces "Extra-check coming in v1.1"
 * - Menu renders all 5 check options
 * - Successful task start shows confirmation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { ExtraCheckMenu } from "../extra-check-menu";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ExtraCheckMenu", () => {
  it("renders the '+ Extra check' button", () => {
    render(<ExtraCheckMenu runId="run-1" phaseId="phase-1" />);
    expect(screen.getByText(/\+ Extra check/i)).toBeTruthy();
  });

  it("opens menu with all 5 check options on click", () => {
    render(<ExtraCheckMenu runId="run-1" phaseId="phase-1" />);
    fireEvent.click(screen.getByText(/\+ Extra check/i));
    expect(screen.getByText("Design critique")).toBeTruthy();
    expect(screen.getByText("Completion verifier")).toBeTruthy();
    expect(screen.getByText("KB lookup")).toBeTruthy();
    expect(screen.getByText("Explore-light scan")).toBeTruthy();
    expect(screen.getByText("Red-team now")).toBeTruthy();
  });

  it("menu has role=menu", () => {
    render(<ExtraCheckMenu runId="run-1" phaseId="phase-1" />);
    fireEvent.click(screen.getByText(/\+ Extra check/i));
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  // ─── DS-15: 501 stub response ──────────────────────────────────────────────

  it("DS-15: shows 'Extra-check coming in v1.1' when API returns 501", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 501,
      json: () => Promise.resolve({ stub: true }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <ExtraCheckMenu
        runId="run-1"
        phaseId="phase-1"
        extraCheckUrl={() => "/api/test/extra-check"}
      />
    );
    fireEvent.click(screen.getByText(/\+ Extra check/i));
    fireEvent.click(screen.getByText("Design critique"));

    await waitFor(() =>
      expect(screen.getByText(/Extra-check coming in v1.1/i)).toBeTruthy()
    );
  });

  // ─── stub:true in response body ───────────────────────────────────────────

  it("DS-15: shows stub message when response has stub:true", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ taskId: "task-abc", stub: true }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <ExtraCheckMenu
        runId="run-1"
        phaseId="phase-1"
        extraCheckUrl={() => "/api/test/extra-check"}
      />
    );
    fireEvent.click(screen.getByText(/\+ Extra check/i));
    fireEvent.click(screen.getByText("KB lookup"));

    await waitFor(() =>
      expect(screen.getByText(/Extra-check coming in v1.1/i)).toBeTruthy()
    );
  });

  // ─── disabled state ───────────────────────────────────────────────────────

  it("button is disabled when disabled=true", () => {
    render(<ExtraCheckMenu runId="run-1" phaseId="phase-1" disabled={true} />);
    expect(screen.getByLabelText("Extra checks menu")).toBeDisabled();
  });
});
