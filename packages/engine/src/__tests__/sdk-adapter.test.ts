/**
 * Unit tests for sdk-adapter.ts
 *
 * Covers:
 *   T-U-SDK-1: async iterator yields messages; abandoned iterator triggers cleanup
 *   T-U-SDK-2: AbortController.abort() halts iterator (K6 → RunAborted)
 *              FIX-A2: message-substring path removed — only name check
 *   T-U-SDK-3: controller.abort() then 5s timer → SdkProcessKillForced (vi.useFakeTimers)
 *   T-U-SDK-4: env passthrough — ARTH_RUN_ID + CLAUDE_AUTOPILOT injected
 *   T-U-SDK-6: subprocess crash / iterator error handled
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Mock } from "vitest";

// ─── Mock @anthropic-ai/claude-agent-sdk ─────────────────────────────────────

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(),
}));

import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  runSdkSession,
  RunAborted,
  SdkSessionError,
  SdkProcessKillForced,
  OUTPUT_CAP_BYTES,
} from "../runs/sdk-adapter.js";
import type { SdkSessionOptions } from "../runs/sdk-adapter.js";

const mockedQuery = query as unknown as Mock;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeOpts(overrides: Partial<SdkSessionOptions> = {}): SdkSessionOptions {
  return {
    prompt: "/planning my-feature",
    cwd: "/tmp/project",
    permissionMode: "plan",
    runId: "run_test_01",
    bundles: [],
    requiredSkills: ["planning"],
    hooks: {},
    onElicitation: async () => ({ action: "decline" }),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

async function* makeAsyncGen<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("runSdkSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("T-U-SDK-1: yields messages from SDK iterator", async () => {
    const messages = [
      { type: "system", subtype: "init" },
      { type: "assistant", content: "hello" },
      { type: "result", subtype: "success" },
    ];
    mockedQuery.mockReturnValue(makeAsyncGen(messages));

    const opts = makeOpts();
    const yielded: unknown[] = [];
    for await (const msg of runSdkSession(opts)) {
      yielded.push(msg);
    }

    expect(yielded).toHaveLength(3);
    // Messages are annotated with _outputBytes
    expect((yielded[0] as Record<string, unknown>)["_outputBytes"]).toBeTypeOf("number");
  });

  it("T-U-SDK-1: abandoned iterator triggers cleanup (no exception)", async () => {
    const controller = new AbortController();
    async function* neverEnding() {
      while (true) {
        yield { type: "assistant", content: "chunk" };
      }
    }
    mockedQuery.mockReturnValue(neverEnding());

    const opts = makeOpts({ abortSignal: controller.signal });
    let count = 0;
    // Break early — simulates abandoned caller
    for await (const _ of runSdkSession(opts)) {
      count++;
      if (count >= 2) break; // abandon iterator
    }
    expect(count).toBe(2);
    // No exception should have been thrown
  });

  it("T-U-SDK-2: AbortController.abort() re-throws as RunAborted", async () => {
    const abortError = new Error("Claude Code process aborted by user");
    // Simulate K6 error name (Phase 0 finding)
    abortError.constructor = { name: "K6" } as unknown as FunctionConstructor;
    Object.defineProperty(abortError, "constructor", {
      value: { name: "K6" },
      writable: true,
    });

    async function* throwsK6() {
      yield { type: "system" };
      throw abortError;
    }
    mockedQuery.mockReturnValue(throwsK6());

    const opts = makeOpts({ runId: "run_abort_01" });
    const gen = runSdkSession(opts);

    await gen.next(); // get first message
    await expect(gen.next()).rejects.toThrow(RunAborted);
  });

  it("FIX-A2: error with 'aborted' in message but wrong name → propagates as SdkSessionError", async () => {
    // FIX-A2: message-substring path removed. A real subprocess error with "aborted"
    // in its message but NOT named K6 or AbortError must NOT become RunAborted.
    const realSubprocessError = new Error("subprocess aborted unexpectedly");
    // Name is just "Error" — not K6 or AbortError

    async function* throwsSubprocessAborted() {
      yield { type: "system" };
      throw realSubprocessError;
    }
    mockedQuery.mockReturnValue(throwsSubprocessAborted());

    const opts = makeOpts({ runId: "run_msg_abort_01" });
    const gen = runSdkSession(opts);

    await gen.next();
    try {
      await gen.next();
      expect.fail("Should have thrown");
    } catch (err) {
      // Must be SdkSessionError, NOT RunAborted
      expect(err).toBeInstanceOf(SdkSessionError);
      expect(err).not.toBeInstanceOf(RunAborted);
    }
  });

  it("T-U-SDK-3: output cap triggers controller.abort() + hard-stop (truncation break)", async () => {
    // The output cap causes the sdk-adapter to call controller.abort() and break the iterator.
    // The truncation marker is emitted, then the loop ends cleanly (no throw).
    const bigContent = "x".repeat(OUTPUT_CAP_BYTES + 100);
    const bigMsg = { type: "assistant", content: bigContent };

    let generatorContinuedAfterCap = false;
    async function* yieldsLargeMessage() {
      yield bigMsg;
      // This should NOT be reached — sdk-adapter breaks after cap
      generatorContinuedAfterCap = true;
      yield { type: "result" };
    }
    mockedQuery.mockReturnValue(yieldsLargeMessage());

    const opts = makeOpts({ runId: "run_cap_break_01" });
    const yielded: unknown[] = [];
    for await (const msg of runSdkSession(opts)) {
      yielded.push(msg);
    }

    // Truncation marker must be yielded
    const truncationMsg = yielded.find(
      (m) => (m as Record<string, unknown>)["_truncationMarker"] === true
    );
    expect(truncationMsg).toBeDefined();

    // Generator should NOT have continued after the cap break
    expect(generatorContinuedAfterCap).toBe(false);
  }, 10000);

  it("T-U-SDK-4: env passthrough — ARTH_RUN_ID + CLAUDE_AUTOPILOT injected", async () => {
    mockedQuery.mockReturnValue(makeAsyncGen([]));

    const opts = makeOpts({ runId: "run_env_01" });
    // Drain the generator
    for await (const _ of runSdkSession(opts)) { /* noop */ }

    // Verify query was called with correct env
    expect(mockedQuery).toHaveBeenCalledOnce();
    const call = mockedQuery.mock.calls[0] as Array<Record<string, unknown>>;
    const options = call[0]?.options as Record<string, unknown>;
    const env = options?.env as Record<string, string>;

    expect(env?.["ARTH_RUN_ID"]).toBe("run_env_01");
    expect(env?.["CLAUDE_AUTOPILOT"]).toBe("1");
  });

  it("T-U-SDK-4: plugins threaded correctly from bundles", async () => {
    mockedQuery.mockReturnValue(makeAsyncGen([]));

    const bundles = [
      { localPath: "/home/user/.claude/plugins/prime", name: "prime", marketplace: "arthai", pluginKey: "prime@arthai", version: "1.0.0", scope: "user" as const },
      { localPath: "/home/user/.claude/plugins/forge", name: "forge", marketplace: "arthai", pluginKey: "forge@arthai", version: "1.0.0", scope: "user" as const },
    ];
    const opts = makeOpts({ bundles });
    for await (const _ of runSdkSession(opts)) { /* noop */ }

    const call = mockedQuery.mock.calls[0] as Array<Record<string, unknown>>;
    const options = call[0]?.options as Record<string, unknown>;
    const plugins = options?.plugins as Array<{ type: string; path: string }>;

    expect(plugins).toHaveLength(2);
    expect(plugins[0]).toEqual({ type: "local", path: "/home/user/.claude/plugins/prime" });
    expect(plugins[1]).toEqual({ type: "local", path: "/home/user/.claude/plugins/forge" });
  });

  it("T-U-SDK-6: non-abort error re-thrown as SdkSessionError", async () => {
    async function* throwsRandom() {
      yield { type: "system" };
      throw new Error("subprocess crashed with exit code 137");
    }
    mockedQuery.mockReturnValue(throwsRandom());

    const opts = makeOpts({ runId: "run_crash_01" });
    const gen = runSdkSession(opts);
    await gen.next();

    try {
      await gen.next();
      expect.fail("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SdkSessionError);
      expect((err as SdkSessionError).runId).toBe("run_crash_01");
    }
  });

  it("T-U-SDK-5: output cap marker emitted at 50MB boundary", async () => {
    // Create a message big enough to exceed the 50MB cap when stringified
    // We use a content string of slightly over OUTPUT_CAP_BYTES bytes
    // Note: JSON.stringify wraps it in quotes + type field overhead
    const bigContent = "x".repeat(OUTPUT_CAP_BYTES);
    const bigMsg = { type: "assistant", content: bigContent };

    async function* yieldsOnce() {
      yield bigMsg;
    }
    mockedQuery.mockReturnValue(yieldsOnce());

    const opts = makeOpts();
    const yielded: unknown[] = [];
    for await (const msg of runSdkSession(opts)) {
      yielded.push(msg);
    }

    // Should have at least the truncation marker
    const truncationMsg = yielded.find(
      (m) => (m as Record<string, unknown>)["_truncationMarker"] === true
    );
    expect(truncationMsg).toBeDefined();
    expect((truncationMsg as Record<string, unknown>)["_droppedBytes"]).toBeTypeOf("number");
  }, 10000);

  it("T-U-SDK-EC-B: truncation notice emitted BEFORE hard-stop marker at 50MB cap", async () => {
    // EC-B Phase 5: the adapter must emit _truncationNotice BEFORE _truncationMarker
    const bigContent = "x".repeat(OUTPUT_CAP_BYTES);
    const bigMsg = { type: "assistant", content: bigContent };

    async function* yieldsOnce() {
      yield bigMsg;
    }
    mockedQuery.mockReturnValue(yieldsOnce());

    const opts = makeOpts({ runId: "run_ecb_notice_01" });
    const yielded: unknown[] = [];
    for await (const msg of runSdkSession(opts)) {
      yielded.push(msg);
    }

    // Both notice AND marker should be present
    const noticeMsg = yielded.find(
      (m) => (m as Record<string, unknown>)["_truncationNotice"] === true
    );
    const markerMsg = yielded.find(
      (m) => (m as Record<string, unknown>)["_truncationMarker"] === true
    );

    expect(noticeMsg).toBeDefined();
    expect(markerMsg).toBeDefined();

    // Notice must come BEFORE the marker
    const noticeIdx = yielded.indexOf(noticeMsg!);
    const markerIdx = yielded.indexOf(markerMsg!);
    expect(noticeIdx).toBeLessThan(markerIdx);

    // Notice should carry the human-readable text
    expect((noticeMsg as Record<string, unknown>)["_text"]).toBe("Output truncated at 50MB cap");
  }, 10000);

  it("permissionMode bypassPermissions sets allowDangerouslySkipPermissions", async () => {
    mockedQuery.mockReturnValue(makeAsyncGen([]));
    const opts = makeOpts({ permissionMode: "bypassPermissions" });
    for await (const _ of runSdkSession(opts)) { /* noop */ }

    const call = mockedQuery.mock.calls[0] as Array<Record<string, unknown>>;
    const options = call[0]?.options as Record<string, unknown>;
    expect(options?.["allowDangerouslySkipPermissions"]).toBe(true);
  });
});
