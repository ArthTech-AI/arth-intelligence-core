/**
 * turn-timeline-section.test.tsx — the server wrapper never leaks paths, hosts
 * or stacks to the page (red team ATTACK-4); only a fixed message + coarse code.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

const { buildMock } = vi.hoisted(() => ({ buildMock: vi.fn() }));

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@arth/engine", () => {
  class TranscriptReadError extends Error {}
  return {
    buildRunTimeline: buildMock,
    resolveProxyLogPath: () => "/log",
    timelineProjectsDir: () => "/host-claude-projects",
    TranscriptReadError,
  };
});
vi.mock("../turn-timeline", () => ({ TurnTimeline: () => null }));

const engine = await import("@arth/engine");
const { TurnTimelineSection, classifyTimelineError } = await import("../turn-timeline-section");

afterEach(() => {
  cleanup();
  buildMock.mockReset();
  vi.restoreAllMocks();
});

async function renderErr(err: unknown) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  buildMock.mockRejectedValueOnce(err);
  render(await TurnTimelineSection({ sessionId: "s1" }));
  return screen.getByTestId("run-explorer-error");
}

describe("TurnTimelineSection error notice", () => {
  it("passes the resolved proxy log path to buildRunTimeline", async () => {
    buildMock.mockResolvedValueOnce({});
    await TurnTimelineSection({ sessionId: "s1" });
    expect(buildMock).toHaveBeenCalledWith(expect.anything(), "s1", { proxyLogPath: "/log", projectsDir: "/host-claude-projects" });
  });

  it("reads transcripts from the watcher's projects dir, not the dashboard's home dir (#296)", async () => {
    buildMock.mockResolvedValueOnce({});
    await TurnTimelineSection({ sessionId: "s1" });
    expect(buildMock).toHaveBeenCalledWith(expect.anything(), "s1", expect.objectContaining({ projectsDir: "/host-claude-projects" }));
  });

  it("TranscriptReadError: fixed message with code, no path or fs text", async () => {
    const el = await renderErr(
      new engine.TranscriptReadError("/home/someone/.claude/projects/x/s.jsonl", Object.assign(new Error("denied"), { code: "EACCES" })),
    );
    expect(el).toHaveTextContent("Couldn't read this session's turns (code: TranscriptReadError)");
    expect(el.textContent).not.toMatch(/\/Users|\.jsonl|EACCES|denied/);
  });

  it("DB error: coarse code only, no host/port/user/stack", async () => {
    const err = Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5433 user=arth\n    at Socket.<anonymous> (net.js:1:1)"), {
      code: "ECONNREFUSED",
    });
    const el = await renderErr(err);
    expect(el).toHaveTextContent("code: DbError");
    expect(el.textContent).not.toMatch(/10\.1\.2\.3|5433|arth|at Socket|net\.js/);
  });

  it("unknown error: code Unknown, message not rendered, detail logged server-side", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    buildMock.mockRejectedValueOnce(new Error("secret internal detail /etc/passwd"));
    render(await TurnTimelineSection({ sessionId: "s1" }));
    const el = screen.getByTestId("run-explorer-error");
    expect(el).toHaveTextContent("code: Unknown");
    expect(el.textContent).not.toContain("secret internal detail");
    expect(spy).toHaveBeenCalled();
  });

  it("classifies a wrapped DB cause", () => {
    expect(classifyTimelineError({ cause: { name: "PostgresError" } })).toBe("DbError");
    expect(classifyTimelineError("boom")).toBe("Unknown");
  });
});
