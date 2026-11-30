/**
 * auto-tag-toggle.test.tsx — toggle bug regression (first-click swallowed).
 *
 * Verifies that clicking the switch once, immediately after the initial GET
 * resolves, fires a PUT — even if React hasn't committed the re-render yet
 * (the stale-closure fix: toggle reads from a ref, not from the closure state).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AutoTagToggle } from "../auto-tag-toggle";

// ─── Fetch mock ───────────────────────────────────────────────────────────────

let resolveFetch: ((value: Response) => void) | null = null;

function makeGetResponse(enabled: boolean): Response {
  return new Response(JSON.stringify({ enabled }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
function makePutResponse(enabled: boolean): Response {
  return new Response(JSON.stringify({ enabled }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const fetchSpy = vi.fn();

beforeEach(() => {
  resolveFetch = null;
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("AutoTagToggle — first-click toggle regression", () => {
  it("fires PUT on the FIRST click once initial GET has resolved", async () => {
    // The initial GET resolves immediately with enabled=false.
    fetchSpy.mockImplementation((url: string, opts?: RequestInit) => {
      if (!opts || opts.method === "GET" || opts.method === undefined) {
        return Promise.resolve(makeGetResponse(false));
      }
      // PUT — return enabled=true (toggle ON).
      return Promise.resolve(makePutResponse(true));
    });

    render(<AutoTagToggle />);

    // Wait for the initial fetch to resolve and the button to become interactive.
    const button = screen.getByTestId("auto-tag-toggle");
    await waitFor(() => expect(button).not.toBeDisabled());

    // First click — must fire a PUT immediately.
    await act(async () => {
      button.click();
    });

    // Assert the PUT was fired.
    const calls = fetchSpy.mock.calls as [string, RequestInit | undefined][];
    const putCall = calls.find(([, opts]) => opts?.method === "PUT");
    expect(putCall, "first click must fire a PUT").toBeTruthy();
    if (putCall) {
      const body = JSON.parse(putCall[1]?.body as string) as { enabled: boolean };
      expect(body.enabled).toBe(true);
    }
  });

  it("button is disabled and shows loading… while initial GET is pending", async () => {
    // GET never resolves until we say so — simulates a slow network.
    fetchSpy.mockImplementation(() => new Promise((resolve) => { resolveFetch = resolve; }));

    render(<AutoTagToggle />);

    const button = screen.getByTestId("auto-tag-toggle");
    expect(button).toBeDisabled();
    expect(screen.getByText("loading…")).toBeTruthy();

    // Resolve the GET — button should become interactive.
    await act(async () => {
      resolveFetch!(makeGetResponse(false));
    });

    await waitFor(() => expect(button).not.toBeDisabled());
    expect(screen.queryByText("loading…")).toBeNull();
  });
});
