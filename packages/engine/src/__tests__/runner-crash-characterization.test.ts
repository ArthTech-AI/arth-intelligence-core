/**
 * Characterization tests — runner.ts process-level crash recovery.
 *
 * Pins the OBSERVABLE contract of the runner's `unhandledRejection`/`uncaughtException`
 * crash handler BEFORE the runner.ts decomposition (tech-debt-god-objects.md US-1, gating
 * US-3). These assert the behavior of the CURRENT code; if the decomposition changes any
 * observable output (repo writes, bus events, listener hygiene), these tests fail.
 *
 * Gap filled vs. the existing suite: runner-phase5's `T-U-RUNNER-CRASH-SCOPE` only covers
 * the NEGATIVE case (an unrelated rejection is ignored). It does NOT cover:
 *   - the POSITIVE path with an SDK-signature crash,
 *   - CONCURRENT multi-run `activePhaseByRun` state (3 runs in flight at once),
 *   - the `_flushOtelBridge` fan-in invoked per run on crash recovery,
 *   - `destroy()` listener cleanup / maxListeners restoration.
 *
 * Approach: `activePhaseByRun` is the precondition the spec names, so we seed it directly
 * to arrange deterministic concurrent state, fire the REAL `process.emit(...)`, advance the
 * handler's real 10s deadline via fake timers, then assert the REAL observable outputs
 * (repo mutations + bus `run.terminal` events). No SDK sessions are started — the crash
 * handler is process-global and independent of how a phase came to be active.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { RunRunner } from "../runs/runner.js";
import { RunEventBus } from "../api/run-sse-bus.js";
import { RunControlQueue } from "../runs/control.js";
import type { RunsRepo } from "../runs/repo.js";
import type { Narrator } from "../runs/narrator.js";
import type { FlagRegistry } from "../runs/flag-registry.js";

// The crash handler only touches these three repo methods + bus.publish + _flushOtelBridge.
function makeMinimalRepo(): RunsRepo {
  return {
    updatePhaseStatus: vi.fn().mockResolvedValue(undefined),
    compareAndSetRunStatus: vi.fn().mockResolvedValue(true),
    cancelOpenQuestionsForRun: vi.fn().mockResolvedValue(0),
  } as unknown as RunsRepo;
}

function makeRunner() {
  const bus = new RunEventBus();
  const control = new RunControlQueue();
  const repo = makeMinimalRepo();
  const narrator = {} as unknown as Narrator;
  const flagRegistry = {} as unknown as FlagRegistry;
  const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });
  return {
    runner,
    bus,
    repo,
    dispose: () => {
      runner.destroy();
      control.reset();
    },
  };
}

function activePhases(runner: RunRunner): Map<string, string> {
  return (runner as unknown as { activePhaseByRun: Map<string, string> }).activePhaseByRun;
}

const ACTIVE_RUN_STATUSES = ["running", "planning", "paused", "awaiting_user", "awaiting_gate"];

describe("Characterization — runner.ts process-level crash recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("on an SDK-signature crash, marks EVERY active run failed and flushes its OTel bridge", async () => {
    vi.useFakeTimers();
    const { runner, bus, repo, dispose } = makeRunner();
    // _flushOtelBridge is a no-op without a db dep; spy to assert the fan-in is preserved.
    const flushSpy = vi
      .spyOn(runner as unknown as { _flushOtelBridge: (...a: unknown[]) => Promise<void> }, "_flushOtelBridge")
      .mockResolvedValue(undefined);

    // Arrange: 3 concurrent runs mid-phase.
    const active = activePhases(runner);
    active.set("run_a", "rph_a");
    active.set("run_b", "rph_b");
    active.set("run_c", "rph_c");

    const terminal: Array<Record<string, unknown>> = [];
    for (const rid of ["run_a", "run_b", "run_c"]) {
      bus.subscribeRun(rid, (e) => terminal.push(e as unknown as Record<string, unknown>));
    }

    try {
      // Fire the real process-level crash with an SDK failure signature.
      const sdkErr = new Error("sdk_process exited unexpectedly (code 137)");
      sdkErr.name = "SdkProcessKillForced";
      (process as unknown as { emit: (e: string, ...a: unknown[]) => boolean }).emit(
        "unhandledRejection",
        sdkErr,
        Promise.reject(sdkErr).catch(() => {}),
      );

      // The handler defers all work to a 10s deadline timer.
      await vi.advanceTimersByTimeAsync(10_000);

      for (const [rId, phaseId] of [
        ["run_a", "rph_a"],
        ["run_b", "rph_b"],
        ["run_c", "rph_c"],
      ]) {
        expect(repo.updatePhaseStatus).toHaveBeenCalledWith(
          phaseId,
          "failed",
          expect.objectContaining({ summary: expect.stringContaining("sdk_process_crashed") }),
        );
        expect(repo.compareAndSetRunStatus).toHaveBeenCalledWith(rId, ACTIVE_RUN_STATUSES, "failed");
        expect(repo.cancelOpenQuestionsForRun).toHaveBeenCalledWith(rId);
        expect(flushSpy).toHaveBeenCalledWith(rId, "failed", 0);
      }

      // A run.terminal/failed was published for every run.
      const failedRuns = terminal
        .filter((e) => e["type"] === "run.terminal" && e["status"] === "failed")
        .map((e) => e["runId"]);
      expect(new Set(failedRuns)).toEqual(new Set(["run_a", "run_b", "run_c"]));

      // The active map is cleared after recovery.
      expect(active.size).toBe(0);
    } finally {
      dispose();
    }
  });

  it("ignores a non-SDK rejection — active runs are left untouched", async () => {
    vi.useFakeTimers();
    const { runner, repo, dispose } = makeRunner();
    activePhases(runner).set("run_x", "rph_x");

    try {
      const unrelated = new Error("connect ECONNREFUSED 127.0.0.1:5432");
      (process as unknown as { emit: (e: string, ...a: unknown[]) => boolean }).emit(
        "unhandledRejection",
        unrelated,
        Promise.reject(unrelated).catch(() => {}),
      );
      await vi.advanceTimersByTimeAsync(10_000);

      expect(repo.updatePhaseStatus).not.toHaveBeenCalled();
      expect(repo.compareAndSetRunStatus).not.toHaveBeenCalled();
      expect(activePhases(runner).size).toBe(1);
    } finally {
      dispose();
    }
  });

  it("registers a crash handler on construction and fully unwinds it on destroy()", () => {
    const beforeRejection = process.listenerCount("unhandledRejection");
    const beforeUncaught = process.listenerCount("uncaughtException");
    const beforeMax = process.getMaxListeners();

    const { runner } = makeRunner();
    expect(process.listenerCount("unhandledRejection")).toBe(beforeRejection + 1);
    expect(process.listenerCount("uncaughtException")).toBe(beforeUncaught + 1);

    runner.destroy();
    expect(process.listenerCount("unhandledRejection")).toBe(beforeRejection);
    expect(process.listenerCount("uncaughtException")).toBe(beforeUncaught);
    expect(process.getMaxListeners()).toBe(beforeMax);
  });
});
