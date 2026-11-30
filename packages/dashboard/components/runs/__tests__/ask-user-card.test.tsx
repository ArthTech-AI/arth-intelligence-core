/**
 * ask-user-card.test.tsx
 *
 * Tests for AskUserCard:
 * - SC-4: NO role=dialog on the inline card
 * - EC-F: idempotent on question_id (second answer gets "already answered")
 * - Free-text and choice-based rendering
 * - Submit calls the answer endpoint
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AskUserCard } from "../ask-user-card";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  // Stub only the event listeners on the real window (don't replace the whole window object)
  vi.spyOn(window, "addEventListener").mockImplementation(() => {});
  vi.spyOn(window, "removeEventListener").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AskUserCard", () => {
  // ─── SC-4: no role=dialog ─────────────────────────────────────────────────

  it("SC-4: does NOT have role=dialog", () => {
    render(
      <AskUserCard runId="run-1" questionId="q-1" question="Which option?" />
    );
    const dialogs = document.querySelectorAll("[role='dialog']");
    expect(dialogs).toHaveLength(0);
  });

  it("SC-4: has data-testid=inline-question", () => {
    render(
      <AskUserCard runId="run-1" questionId="q-1" question="Which option?" />
    );
    expect(screen.getByTestId("inline-question")).toBeTruthy();
  });

  // ─── Rendering ────────────────────────────────────────────────────────────

  it("renders the question text", () => {
    render(
      <AskUserCard runId="run-1" questionId="q-1" question="Should we add tests?" />
    );
    expect(screen.getByText("Should we add tests?")).toBeTruthy();
  });

  it("renders choice radios when choices are provided", () => {
    render(
      <AskUserCard
        runId="run-1"
        questionId="q-1"
        question="Pick one"
        choices={[{ value: "a", label: "Option A" }, { value: "b", label: "Option B" }]}
      />
    );
    expect(screen.getByLabelText(/Option A/)).toBeTruthy();
    expect(screen.getByLabelText(/Option B/)).toBeTruthy();
  });

  it("shows answered state when answered=true", () => {
    render(
      <AskUserCard
        runId="run-1"
        questionId="q-1"
        question="Done?"
        answered={true}
        answeredValue="yes"
      />
    );
    expect(screen.getByText("Answered")).toBeTruthy();
    expect(screen.getByText("yes")).toBeTruthy();
  });

  // ─── Submit free-text ─────────────────────────────────────────────────────

  it("posts the answer to the correct endpoint", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ questionId: "q-1", status: "answered" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <AskUserCard
        runId="run-42"
        questionId="q-99"
        question="What to do?"
        answerUrl={() => "/api/test/answer"}
      />
    );

    const textarea = screen.getByPlaceholderText(/Type your answer/);
    fireEvent.change(textarea, { target: { value: "Do the right thing" } });
    fireEvent.click(screen.getByText("Submit Answer"));

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/test/answer",
        expect.objectContaining({ method: "POST" })
      )
    );
  });

  // ─── EC-F: idempotent answer ─────────────────────────────────────────────

  it("EC-F: shows stale-tab notice when API returns already-answered", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ status: "already answered" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <AskUserCard
        runId="run-1"
        questionId="q-1"
        question="Again?"
        answerUrl={() => "/api/test/answer"}
      />
    );

    const textarea = screen.getByPlaceholderText(/Type your answer/);
    fireEvent.change(textarea, { target: { value: "My answer" } });
    fireEvent.click(screen.getByText("Submit Answer"));

    await waitFor(() =>
      expect(screen.getByText(/Already answered in another tab/i)).toBeTruthy()
    );
  });

  // ─── Error handling ───────────────────────────────────────────────────────

  it("shows error message on API failure", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ message: "Server error" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(
      <AskUserCard
        runId="run-1"
        questionId="q-1"
        question="Fail?"
        answerUrl={() => "/api/test/answer"}
      />
    );

    const textarea = screen.getByPlaceholderText(/Type your answer/);
    fireEvent.change(textarea, { target: { value: "attempt" } });
    fireEvent.click(screen.getByText("Submit Answer"));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toBeTruthy()
    );
  });
});
