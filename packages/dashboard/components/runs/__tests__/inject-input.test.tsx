/**
 * inject-input.test.tsx
 *
 * Tests for InjectInput:
 * - DS-6: two-step send confirmation (summary line before button)
 * - Character counter ≤2000
 * - Rate-limit pill rendering
 * - Send to agent calls correct endpoint
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { InjectInput } from "../inject-input";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("InjectInput", () => {
  // ─── DS-6: two-step confirmation ─────────────────────────────────────────

  it("DS-6: shows 'This will be injected before the next agent turn' summary line", async () => {
    render(<InjectInput runId="run-1" />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "Add accessibility attributes" } });
    expect(screen.getByText(/This will be injected before the next agent turn/i)).toBeTruthy();
  });

  it("DS-6: Send to agent button is present and initially disabled (empty input)", () => {
    render(<InjectInput runId="run-1" />);
    const btn = screen.getByTestId("inject-send-button");
    expect(btn).toBeDisabled();
  });

  it("DS-6: Send to agent button enables when text is typed", () => {
    render(<InjectInput runId="run-1" />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "some instruction" } });
    expect(screen.getByTestId("inject-send-button")).not.toBeDisabled();
  });

  it("DS-6: two-step — first click on Send shows confirmation prompt without firing POST", () => {
    render(<InjectInput runId="run-1" />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "Add TypeScript strict mode" } });

    // First click: shows confirmation prompt
    fireEvent.click(screen.getByTestId("inject-send-button"));

    // Confirmation UI visible
    expect(screen.getByTestId("inject-confirm-button")).toBeTruthy();
    expect(screen.getByTestId("inject-cancel-button")).toBeTruthy();
    expect(screen.getByText(/Send to agent\?/i)).toBeTruthy();

    // POST must NOT have been called yet
    const mockFetchFn = vi.mocked(fetch);
    expect(mockFetchFn).not.toHaveBeenCalled();
  });

  it("DS-6: two-step — second click on Confirm fires POST", async () => {
    const mockFetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 202,
      json: () => Promise.resolve({ accepted: true }),
    });
    vi.stubGlobal("fetch", mockFetchFn);

    render(<InjectInput runId="run-1" injectUrl={() => "/api/test/inject"} />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "Use TypeScript strict" } });

    // First click
    fireEvent.click(screen.getByTestId("inject-send-button"));
    expect(mockFetchFn).not.toHaveBeenCalled();

    // Second click on confirm
    fireEvent.click(screen.getByTestId("inject-confirm-button"));

    await waitFor(() => expect(mockFetchFn).toHaveBeenCalledTimes(1));
    expect(mockFetchFn).toHaveBeenCalledWith(
      "/api/test/inject",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("DS-6: cancel dismisses the confirmation without firing POST", () => {
    render(<InjectInput runId="run-1" />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "Some instruction" } });

    fireEvent.click(screen.getByTestId("inject-send-button"));
    expect(screen.getByTestId("inject-cancel-button")).toBeTruthy();

    fireEvent.click(screen.getByTestId("inject-cancel-button"));

    // Back to original state — Send button visible, Confirm not
    expect(screen.getByTestId("inject-send-button")).toBeTruthy();
    expect(screen.queryByTestId("inject-confirm-button")).toBeNull();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  // ─── Character counter ─────────────────────────────────────────────────────

  it("shows character count", () => {
    render(<InjectInput runId="run-1" />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "hello" } });
    expect(screen.getByText("5/2000")).toBeTruthy();
  });

  it("disables send when over 2000 chars", () => {
    render(<InjectInput runId="run-1" />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "x".repeat(2001) } });
    expect(screen.getByTestId("inject-send-button")).toBeDisabled();
  });

  // ─── Rate-limit pill ──────────────────────────────────────────────────────

  it("shows remaining injections pill", () => {
    render(<InjectInput runId="run-1" remainingInjections={15} />);
    expect(screen.getByLabelText(/15 of 20 injections remaining/i)).toBeTruthy();
  });

  it("pill uses amber color when ≤3 remaining", () => {
    render(<InjectInput runId="run-1" remainingInjections={2} />);
    const pill = screen.getByLabelText(/2 of 20 injections remaining/i);
    expect(pill.className).toContain("amber");
  });

  // ─── Send to agent ────────────────────────────────────────────────────────

  it("POSTs instruction to inject endpoint (two-step: send + confirm)", async () => {
    const mockFetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 202,
      json: () => Promise.resolve({ accepted: true, queueDepth: 1 }),
    });
    vi.stubGlobal("fetch", mockFetchFn);

    render(<InjectInput runId="run-99" injectUrl={() => "/api/test/inject"} />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "Use TypeScript strict" } });
    // Step 1: Show confirmation
    fireEvent.click(screen.getByTestId("inject-send-button"));
    // Step 2: Confirm
    fireEvent.click(screen.getByTestId("inject-confirm-button"));

    await waitFor(() =>
      expect(mockFetchFn).toHaveBeenCalledWith(
        "/api/test/inject",
        expect.objectContaining({ method: "POST" })
      )
    );
  });

  it("shows error on 429 rate limit response (after two-step confirm)", async () => {
    const mockFetchFn = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: () => Promise.resolve({}),
    });
    vi.stubGlobal("fetch", mockFetchFn);

    render(<InjectInput runId="run-1" injectUrl={() => "/api/test/inject"} />);
    const textarea = screen.getByLabelText("Instruction to inject");
    fireEvent.change(textarea, { target: { value: "over the limit" } });
    fireEvent.click(screen.getByTestId("inject-send-button"));
    fireEvent.click(screen.getByTestId("inject-confirm-button"));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toBeTruthy()
    );
    expect(screen.getByText(/Rate limit reached/i)).toBeTruthy();
  });
});
