/**
 * run-composer.test.tsx
 *
 * Tests for RunComposer:
 * - EC-7: concurrent-run banner blocks Start Planning
 * - EC-I: empty/whitespace input keeps button disabled
 * - Successful run creation navigates
 * - Add 1: Calibrate button presence + href
 * - Add 2: Status banner with various data shapes
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { RunComposer } from "../run-composer";

// Mock next/link to a simple anchor for test environment
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode; [key: string]: unknown }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RunComposer", () => {
  // ─── EC-I: empty / whitespace goal ────────────────────────────────────────

  it("EC-I: Start Planning is disabled when goal is empty", () => {
    render(<RunComposer projectId="proj-1" />);
    const btn = screen.getByTestId("btn-start-planning");
    expect(btn).toBeDisabled();
  });

  it("EC-I: Start Planning is disabled when goal is only whitespace", () => {
    render(<RunComposer projectId="proj-1" />);
    const input = screen.getByLabelText("Feature description");
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByTestId("btn-start-planning")).toBeDisabled();
  });

  it("Start Planning enables once a non-whitespace character is entered", () => {
    render(<RunComposer projectId="proj-1" />);
    const input = screen.getByLabelText("Feature description");
    fireEvent.change(input, { target: { value: "Add login page" } });
    expect(screen.getByTestId("btn-start-planning")).not.toBeDisabled();
  });

  // ─── EC-7: concurrent-run blocking banner ─────────────────────────────────

  it("EC-7: shows active-run banner when activeRun is set", () => {
    render(
      <RunComposer
        projectId="proj-1"
        activeRun={{ runId: "run-abc", goal: "Build auth", status: "running" }}
      />
    );
    expect(screen.getByTestId("active-run-banner")).toBeTruthy();
    expect(screen.getByText(/A mission is already active for this project/i)).toBeTruthy();
  });

  it("EC-7: Start Planning is disabled when activeRun is set", () => {
    render(
      <RunComposer
        projectId="proj-1"
        activeRun={{ runId: "run-abc", goal: "Build auth", status: "running" }}
      />
    );
    const input = screen.getByLabelText("Feature description");
    fireEvent.change(input, { target: { value: "Another feature" } });
    expect(screen.getByTestId("btn-start-planning")).toBeDisabled();
  });

  // ─── Successful creation ───────────────────────────────────────────────────

  it("calls POST and invokes onRunCreated with runId on success", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: () => Promise.resolve({ runId: "run-xyz" }),
    });
    vi.stubGlobal("fetch", mockFetch);
    const onRunCreated = vi.fn();

    render(
      <RunComposer
        projectId="proj-1"
        onRunCreated={onRunCreated}
        createUrl={() => "/api/test/runs"}
      />
    );
    const input = screen.getByLabelText("Feature description");
    fireEvent.change(input, { target: { value: "Build the orchestrate tab" } });
    fireEvent.click(screen.getByTestId("btn-start-planning"));

    await waitFor(() => expect(onRunCreated).toHaveBeenCalledWith("run-xyz"));
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/test/runs",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("shows 409 error when concurrent run exists (server-side check)", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: () => Promise.resolve({ message: "Already active" }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<RunComposer projectId="proj-1" createUrl={() => "/api/test/runs"} />);
    const input = screen.getByLabelText("Feature description");
    fireEvent.change(input, { target: { value: "New feature" } });
    fireEvent.click(screen.getByTestId("btn-start-planning"));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toBeTruthy()
    );
  });

  // ─── DS-12: empty state copy ───────────────────────────────────────────────

  it("DS-12: shows orientation copy when input is empty", () => {
    render(<RunComposer projectId="proj-1" />);
    expect(screen.getByText(/Arth runs \/planning/i)).toBeTruthy();
    expect(screen.getByText(/15.45 minutes/i)).toBeTruthy();
  });

  // ─── Add 1: Calibrate button ──────────────────────────────────────────────

  it("Add 1: renders Calibrate button", () => {
    render(<RunComposer projectId="proj-1" />);
    const btn = screen.getByTestId("btn-calibrate");
    expect(btn).toBeTruthy();
  });

  it("Add 1: Calibrate button links to /project/[id]/calibrate", () => {
    render(<RunComposer projectId="my-proj" />);
    const btn = screen.getByTestId("btn-calibrate");
    expect(btn.getAttribute("href")).toBe("/project/my-proj/calibrate");
  });

  // ─── Add 2: Status banner ─────────────────────────────────────────────────

  it("Add 2: renders status banner with full data", () => {
    render(
      <RunComposer
        projectId="proj-1"
        projectName="acme-app"
        gitState={{ branch: "fix/123", uncommitted: 5, unpushed: 0, lastCommitMsg: "", lastCommitTime: "" }}
        latestSession={{ sessionId: "s1", startedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString() }}
      />
    );
    const banner = screen.getByTestId("composer-status-banner");
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain("acme-app");
    expect(banner.textContent).toContain("fix/123");
    expect(banner.textContent).toContain("5 uncommitted");
    expect(banner.textContent).toContain("Recent session");
  });

  it("Add 2: renders status banner with branch-only data", () => {
    render(
      <RunComposer
        projectId="proj-1"
        projectName="arth"
        gitState={{ branch: "main", uncommitted: 0, unpushed: 0, lastCommitMsg: "", lastCommitTime: "" }}
      />
    );
    const banner = screen.getByTestId("composer-status-banner");
    expect(banner.textContent).toContain("arth");
    expect(banner.textContent).toContain("main");
    expect(banner.textContent).not.toContain("uncommitted");
  });

  it("Add 2: renders status banner with project name only when gitState is null", () => {
    render(
      <RunComposer
        projectId="proj-1"
        projectName="acme-app"
        gitState={null}
      />
    );
    const banner = screen.getByTestId("composer-status-banner");
    expect(banner.textContent).toContain("acme-app");
  });

  it("Add 2: does not render status banner when projectName is missing", () => {
    render(<RunComposer projectId="proj-1" />);
    expect(screen.queryByTestId("composer-status-banner")).toBeNull();
  });
});
