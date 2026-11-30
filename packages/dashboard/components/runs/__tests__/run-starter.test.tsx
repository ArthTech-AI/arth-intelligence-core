/**
 * RunStarter: when the optional Claude Agent SDK is missing, the API answers 424
 * with the ONE install command, and the starter shows it (owner decision
 * 2026-11-30). Other errors keep today's message.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

import { RunStarter } from "../run-starter";

const PROJECTS = [{ id: "proj_1", name: "demo", path: "/tmp/demo" }] as never;
const INSTALL = "docker exec arthai-intelligence arth-install-agent-sdk";

function start(): void {
  fireEvent.change(screen.getByTestId("run-starter-goal"), { target: { value: "Add auth" } });
  fireEvent.submit(screen.getByTestId("run-starter-goal").closest("form") as HTMLFormElement);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockClear();
});

describe("RunStarter", () => {
  it("shows the Claude Agent SDK install command on a 424 claude_agent_sdk_missing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "x", code: "claude_agent_sdk_missing", install: INSTALL }),
      { status: 424, headers: { "Content-Type": "application/json" } },
    )));
    render(<RunStarter projects={PROJECTS} />);
    start();
    await waitFor(() => expect(screen.getByTestId("run-starter-install-command").textContent).toBe(INSTALL));
    expect(screen.getByRole("alert").textContent).toContain("needs the Claude Agent SDK");
    expect(push).not.toHaveBeenCalled();
  });

  it("other errors show the API message and no install command", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "A run is already active for this project", code: "concurrent_run" }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    )));
    render(<RunStarter projects={PROJECTS} />);
    start();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("A run is already active for this project"));
    expect(screen.queryByTestId("run-starter-install-command")).toBeNull();
  });
});
