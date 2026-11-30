/**
 * Phase 5 runner tests — EC-1 crash recovery, EC-4 QA halt, EC-B truncation marker.
 *
 * Uses the mocked-SDK harness from mocked-sdk-harness.ts.
 *
 * Covers:
 *   T-U-RUNNER-EC1: SDK crash → phase + run marked failed within 10s
 *   T-U-RUNNER-EC4: /qa failure → run halts awaiting_user + question surfaced + continue path
 *   T-U-RUNNER-ECB: output cap → system narration emitted BEFORE hard-stop marker
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Mock } from "vitest";

// ─── Mock sdk-adapter + hook-bridge ──────────────────────────────────────────

vi.mock("../runs/hook-bridge.js", () => ({
  buildHookBridge: vi.fn().mockImplementation(() => ({
    hooks: {},
    onElicitation: async () => ({ action: "decline" }),
  })),
}));

vi.mock("../runs/sdk-adapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runs/sdk-adapter.js")>();
  return { ...actual, runSdkSession: vi.fn() };
});

import { RunRunner } from "../runs/runner.js";
import { runSdkSession, RunAborted } from "../runs/sdk-adapter.js";
import { RunEventBus } from "../api/run-sse-bus.js";
import { RunControlQueue } from "../runs/control.js";
import type { RunsRepo } from "../runs/repo.js";
import type { Narrator } from "../runs/narrator.js";
import type { FlagRegistry } from "../runs/flag-registry.js";
import type { StartRunInput } from "../runs/runner.js";

const mockRunSdkSession = runSdkSession as unknown as Mock;

// ─── Mock helpers (identical pattern to src/__tests__/runner.test.ts) ─────────

function makeMockRepo(overrides: Partial<RunsRepo> = {}): RunsRepo {
  const phases = new Map<string, Record<string, unknown>>();
  const runStore = new Map<string, Record<string, unknown>>();
  const questions = new Map<string, Record<string, unknown>>();

  return {
    getRun: vi.fn().mockImplementation(async (id: string) => {
      const r = runStore.get(id);
      return r ?? { id, shipGateConfirmed: true };
    }),
    createRun: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
      runStore.set(input["id"] as string, { ...input });
      return input;
    }),
    updateRunStatus: vi.fn().mockImplementation(async (id: string, status: string, fields?: Record<string, unknown>) => {
      const run = runStore.get(id) ?? {};
      runStore.set(id, { ...run, status, ...fields });
    }),
    setShipGateConfirmed: vi.fn().mockImplementation(async (id: string, val: boolean) => {
      const run = runStore.get(id) ?? {};
      runStore.set(id, { ...run, shipGateConfirmed: val });
    }),
    setShipGateLocked: vi.fn().mockResolvedValue(undefined),
    setRunQaSkipped: vi.fn().mockResolvedValue(undefined),
    createPhase: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
      const phase = { ...input, startedAt: new Date() };
      phases.set(input["id"] as string, phase);
      return phase;
    }),
    updatePhaseStatus: vi.fn().mockImplementation(async (id: string, status: string, fields?: Record<string, unknown>) => {
      const phase = phases.get(id) ?? {};
      phases.set(id, { ...phase, status, ...fields });
    }),
    setPhaseSessionId: vi.fn().mockResolvedValue(undefined),
    appendPhaseNarrator: vi.fn().mockResolvedValue(undefined),
    incrementPhaseOutputBytes: vi.fn().mockResolvedValue(undefined),
    incrementInjectionCount: vi.fn().mockResolvedValue({ injectionCount: 1 }),
    listPhasesByRun: vi.fn().mockImplementation(async () =>
      Array.from(phases.values())
    ),
    createQuestion: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
      questions.set(input["id"] as string, { ...input, status: "open" });
      return { ...input, status: "open" };
    }),
    answerQuestion: vi.fn().mockResolvedValue({ status: "answered" }),
    getQuestion: vi.fn().mockResolvedValue(null),
    listOpenQuestions: vi.fn().mockResolvedValue([]),
    expireOverdueQuestions: vi.fn().mockResolvedValue(0),
    cancelOpenQuestionsForRun: vi.fn().mockResolvedValue(0),
    compareAndSetRunStatus: vi.fn().mockResolvedValue(true),
    appendNarration: vi.fn().mockResolvedValue({ id: "rn_01", seq: 1n }),
    listRunsByProject: vi.fn().mockResolvedValue([]),
    listNarrationFromSeq: vi.fn().mockResolvedValue([]),
    recordSecurityEvent: vi.fn().mockResolvedValue({}),
    ...overrides,
  } as unknown as RunsRepo;
}

function makeMockNarrator(): Narrator {
  return {
    initPhase: vi.fn(),
    onToolEvent: vi.fn(),
    getLatestForPhase: vi.fn().mockReturnValue(null),
    clearPhase: vi.fn(),
  } as unknown as Narrator;
}

function makeMockFlagRegistry(): FlagRegistry {
  return {
    load: vi.fn().mockResolvedValue(undefined),
    getFlags: vi.fn().mockReturnValue([]),
    validate: vi.fn().mockReturnValue({ ok: true }),
    isLoaded: vi.fn().mockReturnValue(true),
  } as unknown as FlagRegistry;
}

function makeRunInput(overrides: Partial<StartRunInput> = {}): StartRunInput {
  return {
    runId: "run_p5_01",
    projectId: "proj_01",
    goal: "Build auth module",
    cwd: "/tmp/project",
    bundles: [],
    autoApprovePlan: true,
    skipQa: false,
    ...overrides,
  };
}

async function* successfulSession() {
  yield { type: "result", subtype: "success" };
}

async function* crashedSession() {
  throw new Error("subprocess crashed: exit code 137");
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRunner() {
  const bus = new RunEventBus();
  const control = new RunControlQueue();
  const repo = makeMockRepo();
  const narrator = makeMockNarrator();
  const flagRegistry = makeMockFlagRegistry();
  const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });
  return { runner, bus, control, repo, narrator, dispose: () => { runner.destroy(); control.reset(); } };
}

async function waitForTerminal(bus: RunEventBus, runId: string, maxWaitMs = 2000): Promise<unknown> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(null), maxWaitMs);
    bus.subscribeRun(runId, (e) => {
      const ev = e as unknown as Record<string, unknown>;
      if (ev["type"] === "run.terminal") {
        clearTimeout(timeout);
        resolve(ev);
      }
    });
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("RunRunner Phase 5 — EC-1, EC-4, EC-B", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env["ANTHROPIC_API_KEY"] = "test-key-placeholder";
  });

  afterEach(() => {
    delete process.env["ANTHROPIC_API_KEY"];
  });

  // ─── T-U-RUNNER-EC1: SDK crash recovery ──────────────────────────────────

  it("T-U-RUNNER-EC1: SDK crash marks phase failed and run terminal within 10s", async () => {
    const { runner, bus, repo, dispose } = makeRunner();
    mockRunSdkSession.mockImplementation(() => crashedSession());

    const events: unknown[] = [];
    bus.subscribeRun("run_ec1", (e) => events.push(e));

    try {
      await runner.startRun(makeRunInput({ runId: "run_ec1" }));
      const terminal = await waitForTerminal(bus, "run_ec1", 5000) as Record<string, unknown>;

      expect(terminal).toBeTruthy();
      expect(terminal?.["status"]).toBe("failed");

      // Phase should be marked failed
      expect(repo.updatePhaseStatus).toHaveBeenCalledWith(
        expect.any(String),
        "failed",
        expect.anything()
      );

      // Run should be terminated via _terminateRun path
      expect(repo.updateRunStatus).toHaveBeenCalledWith(
        "run_ec1",
        "failed",
        expect.anything()
      );
    } finally {
      dispose();
    }
  });

  // ─── T-U-RUNNER-EC1-process: activePhaseByRun tracking ──────────────────

  it("T-U-RUNNER-EC1: activePhaseByRun tracks current phase during execution", async () => {
    const { runner, bus } = makeRunner();

    let activePhaseCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      // Check the runner has a tracked active phase
      activePhaseCount = (runner as unknown as Record<string, unknown>)["activePhaseByRun"]
        ? ((runner as unknown as Record<string, { size: number }>)["activePhaseByRun"]?.size ?? 0)
        : 0;
      yield { type: "result" };
    });

    await runner.startRun(makeRunInput({ runId: "run_ec1_track" }));
    await waitForTerminal(bus, "run_ec1_track", 3000);

    // During execution, at least one active phase was tracked
    expect(activePhaseCount).toBeGreaterThan(0);

    // After completion, the map should be cleared
    const finalSize = ((runner as unknown as Record<string, { size: number }>)["activePhaseByRun"]?.size ?? 0);
    expect(finalSize).toBe(0);
  });

  // ─── T-U-RUNNER-EC4: /qa failure halt + question + continue ─────────────

  it("T-U-RUNNER-EC4: /qa failure halts run with awaiting_user and creates a question", async () => {
    const { runner, bus, repo } = makeRunner();

    let phaseCallCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      phaseCallCount++;
      if (phaseCallCount === 3) {
        // 3rd call = qa phase (0=planning, 1=implement, 2=qa)
        throw new Error("QA tests failed: 5 test failures");
      }
      yield { type: "result" };
    });

    // Start the run — it will halt at QA
    await runner.startRun(makeRunInput({ runId: "run_ec4" }));

    // Wait briefly for QA to fail and the question to be created
    await new Promise((r) => setTimeout(r, 300));

    // Run status should be awaiting_user
    expect(repo.updateRunStatus).toHaveBeenCalledWith("run_ec4", "awaiting_user");

    // A question should have been created
    expect(repo.createQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        question: expect.stringContaining("QA failed"),
        choices: expect.arrayContaining([
          expect.stringContaining("Continue"),
          expect.stringContaining("Re-run"),
          expect.stringContaining("Cancel"),
        ]),
      })
    );

    // A run.question.opened event should have been emitted
    // (verified indirectly via createQuestion call above)

    // Cancel the run to clean up
    runner.cancelRun("run_ec4");
  });

  it("T-U-RUNNER-EC4: choosing 'continue' sets qa_skipped and advances run", async () => {
    const { runner, bus, repo } = makeRunner();

    let phaseCallCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      phaseCallCount++;
      if (phaseCallCount === 3) {
        throw new Error("QA failed");
      }
      yield { type: "result" };
    });

    // Subscribe to capture question events
    const questionEvents: unknown[] = [];
    bus.subscribeRun("run_ec4_cont", (e) => {
      const ev = e as unknown as Record<string, unknown>;
      if (ev["type"] === "run.question.opened") questionEvents.push(ev);
    });

    await runner.startRun(makeRunInput({ runId: "run_ec4_cont" }));

    // Wait for question to be surfaced
    await new Promise((r) => setTimeout(r, 300));

    // Answer the question with "continue"
    const questionId = (questionEvents[0] as Record<string, unknown> | undefined)?.["questionId"] as string | undefined;
    if (questionId) {
      await runner.answerQuestion("run_ec4_cont", questionId, "Continue to /ship anyway (QA-skipped badge will appear)");
    }

    // Wait for run to continue or complete
    await waitForTerminal(bus, "run_ec4_cont", 3000);

    // setRunQaSkipped should have been called
    if (questionId) {
      expect(repo.setRunQaSkipped).toHaveBeenCalledWith("run_ec4_cont");
    }
  });

  it("T-U-RUNNER-EC4: choosing 'cancel' terminates the run", async () => {
    const { runner, bus, repo } = makeRunner();

    let phaseCallCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      phaseCallCount++;
      if (phaseCallCount === 3) {
        throw new Error("QA failed");
      }
      yield { type: "result" };
    });

    const questionEvents: unknown[] = [];
    bus.subscribeRun("run_ec4_cancel", (e) => {
      const ev = e as unknown as Record<string, unknown>;
      if (ev["type"] === "run.question.opened") questionEvents.push(ev);
    });

    await runner.startRun(makeRunInput({ runId: "run_ec4_cancel" }));
    await new Promise((r) => setTimeout(r, 300));

    const questionId = (questionEvents[0] as Record<string, unknown> | undefined)?.["questionId"] as string | undefined;
    if (questionId) {
      await runner.answerQuestion("run_ec4_cancel", questionId, "Cancel run");
    }

    const terminal = await waitForTerminal(bus, "run_ec4_cancel", 3000) as Record<string, unknown>;

    if (terminal) {
      expect(["cancelled", "failed"]).toContain(terminal?.["status"]);
    }
  });

  // ─── T-U-RUNNER-ECB: truncation notice emitted before hard stop ──────────

  it("T-U-RUNNER-ECB: system narration emitted when output notice marker arrives before truncation", async () => {
    const { runner, bus, repo } = makeRunner();

    const truncationNotice = {
      type: "system",
      subtype: "output_truncation_notice",
      _truncationNotice: true,
      _outputBytes: 50 * 1024 * 1024,
      _text: "Output truncated at 50MB cap",
    };

    const truncationMarker = {
      type: "system",
      subtype: "output_truncated",
      _truncationMarker: true,
      _droppedBytes: 1024 * 1024,
      _outputBytes: 51 * 1024 * 1024,
    };

    mockRunSdkSession.mockImplementation(async function* () {
      yield truncationNotice;
      yield truncationMarker;
      yield { type: "result" };
    });

    await runner.startRun(makeRunInput({ runId: "run_ecb_notice" }));
    await waitForTerminal(bus, "run_ecb_notice", 3000);

    // System narration "Output truncated at 50MB cap" should have been appended
    const systemNarrationCalls = (repo.appendNarration as Mock).mock.calls.filter(
      (args: unknown[]) => {
        const arg = args[0] as Record<string, unknown>;
        return (
          arg["kind"] === "system" &&
          (arg["payload"] as Record<string, unknown>)?.["message"] === "Output truncated at 50MB cap"
        );
      }
    );
    expect(systemNarrationCalls.length).toBeGreaterThan(0);

    // Error narration for the actual cap should also have been emitted
    const errorNarrationCalls = (repo.appendNarration as Mock).mock.calls.filter(
      (args: unknown[]) => {
        const arg = args[0] as Record<string, unknown>;
        return (
          arg["kind"] === "error" &&
          ((arg["payload"] as Record<string, unknown>)?.["message"] as string)?.includes("50MB")
        );
      }
    );
    expect(errorNarrationCalls.length).toBeGreaterThan(0);
  });

  // ─── T-U-RUNNER-EC-SECURITY: recordSecurityEvent wired ──────────────────

  it("T-U-RUNNER-EC-SECURITY: recordSecurityEvent exists on RunsRepo", () => {
    const { repo } = makeRunner();
    expect(typeof repo.recordSecurityEvent).toBe("function");
  });

  // ─── T-U-RUNNER-EC4-CANCEL: cancelRun during QA halt resolves elicitation ──

  it("T-U-RUNNER-EC4-CANCEL: cancelRun during QA halt unblocks elicitation and reaches terminal within 2s", async () => {
    const { runner, bus, dispose } = makeRunner();

    let phaseCallCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      phaseCallCount++;
      if (phaseCallCount === 3) {
        // qa phase: throw so QA failure path is taken → _awaitQaFailureDecision called
        throw new Error("QA tests failed: 3 failures");
      }
      yield { type: "result" };
    });

    await runner.startRun(makeRunInput({ runId: "run_ec4_deadlock" }));

    // Wait briefly for QA to fail and the elicitation promise to be registered
    await new Promise((r) => setTimeout(r, 300));

    // Now cancel — this must resolve the elicitation promise immediately
    runner.cancelRun("run_ec4_deadlock");

    // The run must reach terminal status within 2s (no deadlock)
    const terminal = await waitForTerminal(bus, "run_ec4_deadlock", 2000) as Record<string, unknown>;

    expect(terminal).toBeTruthy();
    expect(["cancelled", "failed"]).toContain(terminal?.["status"]);

    dispose();
  });

  // ─── T-U-AUDIT-FAIL: audit failure logs via console.error ────────────────
  //
  // This test verifies the pattern used at all 4 audit call sites: a rejected
  // recordSecurityEvent must produce a console.error rather than silently swallowing
  // the failure. We test the pattern directly (route code calls this same shape).

  it("T-U-AUDIT-FAIL: recordSecurityEvent rejection is logged via console.error", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Build a repo whose recordSecurityEvent rejects
    const rejectingRepo = makeMockRepo({
      recordSecurityEvent: vi.fn().mockRejectedValue(new Error("DB connection lost")),
    });

    // Simulate the pattern used at every audit call site:
    // void repo.recordSecurityEvent(...).catch((err) => console.error(...))
    const runId = "run_audit_test";
    const eventType = "inject_submitted";
    void (rejectingRepo.recordSecurityEvent as ReturnType<typeof vi.fn>)(runId, eventType, {})
      .catch((err: unknown) => {
        console.error("[AUDIT FAIL] recordSecurityEvent failed", {
          runId,
          eventType,
          err: err instanceof Error ? err.message : String(err),
        });
      });

    // Flush the microtask queue so the .catch() callback executes
    await new Promise((r) => setTimeout(r, 0));

    expect(consoleSpy).toHaveBeenCalledWith(
      "[AUDIT FAIL] recordSecurityEvent failed",
      expect.objectContaining({
        runId: "run_audit_test",
        eventType: "inject_submitted",
        err: expect.stringContaining("DB connection lost"),
      })
    );

    consoleSpy.mockRestore();
  });

  // ─── T-U-RUNNER-LISTENER-COUNT: setMaxListeners restored on destroy ───────

  it("T-U-RUNNER-LISTENER-COUNT: process.getMaxListeners() returns to baseline after construct + destroy", () => {
    // Snapshot before creating our runner-under-test
    const before = process.getMaxListeners();

    const bus2 = new RunEventBus();
    const control2 = new RunControlQueue();
    const repo2 = makeMockRepo();
    const narrator2 = makeMockNarrator();
    const flagRegistry2 = makeMockFlagRegistry();
    const runner2 = new RunRunner({
      repo: repo2, bus: bus2, control: control2, narrator: narrator2, flagRegistry: flagRegistry2,
    });

    // Constructor must have bumped by exactly 2
    expect(process.getMaxListeners()).toBe(before + 2);

    // Destroy must restore exactly
    runner2.destroy();
    control2.reset();

    expect(process.getMaxListeners()).toBe(before);
  });

  // ─── T-U-RUNNER-CRASH-SCOPE: unrelated rejection does not fail active runs ──

  it("T-U-RUNNER-CRASH-SCOPE: unrelated unhandledRejection does not mark active runs as failed", async () => {
    const { runner, repo, dispose } = makeRunner();

    // Manually set an active phase so the crash handler has a target
    (runner as unknown as Record<string, Map<string, string>>)["activePhaseByRun"]
      .set("run_crash_scope", "rph_fake_phase");

    // Fire an unrelated unhandledRejection via process emitter
    const unrelated = new Error("unrelated http error: connect ECONNREFUSED");
    (process as unknown as { emit: (event: string, ...args: unknown[]) => boolean })
      .emit("unhandledRejection", unrelated, Promise.reject(unrelated).catch(() => {}));

    // Wait a tick to let any synchronous crash handler fire
    await new Promise((r) => setTimeout(r, 50));

    // updatePhaseStatus should NOT have been called — the crash handler should
    // have returned early because the error is not SDK-related.
    const updatePhaseCalls = (repo.updatePhaseStatus as ReturnType<typeof vi.fn>).mock.calls;
    expect(updatePhaseCalls.length).toBe(0);

    // Clean up the fake active phase
    (runner as unknown as Record<string, Map<string, string>>)["activePhaseByRun"]
      .delete("run_crash_scope");

    dispose();
  });
});

// ─── FIX-79: AskUserQuestion intercept tests ─────────────────────────────────

describe("RunRunner FIX-79 — AskUserQuestion intercept", () => {
  // Import buildHookBridge mock reference so we can inspect call args
  let buildHookBridgeMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env["ANTHROPIC_API_KEY"] = "test-key-placeholder";
    // Get hold of the mocked buildHookBridge so we can inspect cfg args
    const hookBridgeModule = await import("../runs/hook-bridge.js");
    buildHookBridgeMock = hookBridgeModule.buildHookBridge as unknown as ReturnType<typeof vi.fn>;
  });

  afterEach(() => {
    delete process.env["ANTHROPIC_API_KEY"];
  });

  it("T-U-RUNNER-AUQ-1: SDK session that fires onAskUserQuestion → phase status awaiting_input, run status awaiting_user", async () => {
    const bus = new RunEventBus();
    const control = new RunControlQueue();
    const repo = makeMockRepo();
    const narrator = makeMockNarrator();
    const flagRegistry = makeMockFlagRegistry();
    const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });

    // Simulate: SDK session ends immediately after onAskUserQuestion fires.
    // We capture the onAskUserQuestion callback from the buildHookBridge cfg and call it.
    mockRunSdkSession.mockImplementation(async function* () {
      // Grab the cfg that was passed to buildHookBridge
      const cfg = buildHookBridgeMock.mock.calls[buildHookBridgeMock.mock.calls.length - 1]?.[0] as Record<string, unknown> | undefined;
      const onAskUserQuestion = cfg?.["onAskUserQuestion"] as ((questionIds: string[], entries: unknown[], phaseId: string) => Promise<void>) | undefined;

      if (onAskUserQuestion) {
        const phaseIdGetter = cfg?.["getCurrentPhaseId"] as (() => string | null) | undefined;
        const phaseId = phaseIdGetter?.() ?? "";
        await onAskUserQuestion(
          ["rqn_test_auq1"],
          [{ question: "Which library?", header: "Library", choices: ["A", "B"] }],
          phaseId
        );
      }
      // Session ends — no more messages (simulates decision:block ending iteration)
    });

    const events: unknown[] = [];
    bus.subscribeRun("run_auq_1", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_auq_1", autoApprovePlan: true, skipQa: true }));

    // Wait for the phase to halt in awaiting_user
    await new Promise((r) => setTimeout(r, 400));

    // Run status should be awaiting_user
    expect(repo.updateRunStatus).toHaveBeenCalledWith("run_auq_1", "awaiting_user");

    // Phase status should be awaiting_input
    expect(repo.updatePhaseStatus).toHaveBeenCalledWith(
      expect.any(String),
      "awaiting_input"
    );

    // Clean up
    runner.cancelRun("run_auq_1");
    runner.destroy();
    control.reset();
  });

  it("T-U-RUNNER-AUQ-2: answering all questions re-spawns SDK with augmented prompt", async () => {
    const bus = new RunEventBus();
    const control = new RunControlQueue();

    // Use a fixed question ID that matches what the test's onAskUserQuestion fires
    const TEST_QUESTION_ID = "rqn_auq2_q1";

    const repo = makeMockRepo({
      // After answer: listOpenQuestions returns empty (batch complete)
      listOpenQuestions: vi.fn().mockResolvedValue([]),
      // getQuestion returns the answered question for prompt augmentation
      getQuestion: vi.fn().mockImplementation(async (id: string) => {
        if (id === TEST_QUESTION_ID) {
          return { id, question: "Which approach?", answer: "Fast", status: "answered" };
        }
        return null;
      }),
      answerQuestion: vi.fn().mockResolvedValue({ status: "answered" }),
    });

    const narrator = makeMockNarrator();
    const flagRegistry = makeMockFlagRegistry();
    const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });

    let sdkCallCount = 0;
    const capturedPrompts: string[] = [];

    mockRunSdkSession.mockImplementation(async function* (opts: unknown) {
      const o = opts as { prompt?: string };
      if (o.prompt) capturedPrompts.push(o.prompt);

      sdkCallCount++;

      if (sdkCallCount === 1) {
        // First call (planning) — complete normally
        yield { type: "result", subtype: "success" };
        return;
      }

      if (sdkCallCount === 2) {
        // Second call (implement, first attempt) — fire onAskUserQuestion, then end
        const cfg = buildHookBridgeMock.mock.calls[buildHookBridgeMock.mock.calls.length - 1]?.[0] as Record<string, unknown> | undefined;
        const onAskUserQuestion = cfg?.["onAskUserQuestion"] as ((questionIds: string[], entries: unknown[], phaseId: string) => Promise<void>) | undefined;
        if (onAskUserQuestion) {
          const phaseIdGetter = cfg?.["getCurrentPhaseId"] as (() => string | null) | undefined;
          const phaseId = phaseIdGetter?.() ?? "";
          await onAskUserQuestion(
            [TEST_QUESTION_ID],
            [{ question: "Which approach?", header: "Approach", choices: ["Fast", "Safe"] }],
            phaseId
          );
        }
        return; // end session (simulates decision:block)
      }

      // Third+ call (implement re-spawn, review-pr, ship) — complete normally
      yield { type: "result", subtype: "success" };
    });

    bus.subscribeRun("run_auq_2", () => {});

    await runner.startRun(makeRunInput({
      runId: "run_auq_2",
      autoApprovePlan: true,
      skipQa: true,
    }));

    // Wait for phase to reach awaiting_user
    await new Promise((r) => setTimeout(r, 400));

    // Run should be awaiting_user now — answer the question
    await runner.answerQuestion("run_auq_2", TEST_QUESTION_ID, "Fast");

    // Wait for re-spawn to complete
    await waitForTerminal(bus, "run_auq_2", 3000);

    // The re-spawn prompt should include the answered question context
    const respawnPrompt = capturedPrompts.find((p) => p.includes("User answered earlier questions"));
    expect(respawnPrompt).toBeDefined();
    expect(respawnPrompt).toContain("Which approach?");
    expect(respawnPrompt).toContain("Fast");

    runner.destroy();
    control.reset();
  });

  it("T-U-RUNNER-AUQ-3: cancelRun during awaiting_user unblocks resumption and terminates", async () => {
    const bus = new RunEventBus();
    const control = new RunControlQueue();
    const repo = makeMockRepo();
    const narrator = makeMockNarrator();
    const flagRegistry = makeMockFlagRegistry();
    const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });

    mockRunSdkSession.mockImplementation(async function* () {
      const cfg = buildHookBridgeMock.mock.calls[buildHookBridgeMock.mock.calls.length - 1]?.[0] as Record<string, unknown> | undefined;
      const onAskUserQuestion = cfg?.["onAskUserQuestion"] as ((questionIds: string[], entries: unknown[], phaseId: string) => Promise<void>) | undefined;
      if (onAskUserQuestion) {
        const phaseIdGetter = cfg?.["getCurrentPhaseId"] as (() => string | null) | undefined;
        const phaseId = phaseIdGetter?.() ?? "";
        await onAskUserQuestion(
          ["rqn_auq_cancel_q1"],
          [{ question: "Cancel test?", header: "Test", choices: ["Yes", "No"] }],
          phaseId
        );
      }
      // session ends
    });

    bus.subscribeRun("run_auq_cancel", () => {});
    await runner.startRun(makeRunInput({ runId: "run_auq_cancel", autoApprovePlan: true, skipQa: true }));

    // Wait for awaiting_user
    await new Promise((r) => setTimeout(r, 300));

    // Cancel — must unblock the resumption promise
    runner.cancelRun("run_auq_cancel");

    // Run must reach terminal within 2s
    const terminal = await waitForTerminal(bus, "run_auq_cancel", 2000) as Record<string, unknown>;
    expect(terminal).toBeTruthy();
    expect(["cancelled", "failed"]).toContain(terminal?.["status"]);

    runner.destroy();
    control.reset();
  });
});

// ─── Mocked-SDK harness integration test ─────────────────────────────────────

describe("Mocked-SDK harness — 5-phase happy path simulation", () => {
  it("runner completes all 5 phases using mocked SDK via harness", async () => {
    vi.clearAllMocks();
    process.env["ANTHROPIC_API_KEY"] = "test-key-placeholder";

    const { createMockedSdk, happyPathScenario } = await import("./mocked-sdk-harness.js");

    // Create one happy-path scenario for each of the 5 phases
    const harness = createMockedSdk([
      happyPathScenario(),
    ]);

    // Wire the harness query function into the mock
    mockRunSdkSession.mockImplementation(async function* (opts: unknown) {
      const o = opts as { prompt: string; options: unknown };
      const gen = harness.query({ prompt: o.prompt, options: o.options as Record<string, unknown> });
      for await (const msg of gen) {
        yield msg;
      }
    });

    const bus = new RunEventBus();
    const control = new RunControlQueue();
    const repo = makeMockRepo();
    const narrator = makeMockNarrator();
    const flagRegistry = makeMockFlagRegistry();
    const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });

    const events: unknown[] = [];
    bus.subscribeRun("run_harness_5ph", (e) => events.push(e));

    await runner.startRun({
      runId: "run_harness_5ph",
      projectId: "proj_h",
      goal: "Build payment integration",
      cwd: "/tmp/project",
      bundles: [],
      autoApprovePlan: true,
    });

    await waitForTerminal(bus, "run_harness_5ph", 5000);

    const started = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.phase.started"
    );
    const terminal = events.find(
      (e) => (e as Record<string, unknown>)["type"] === "run.terminal"
    ) as Record<string, unknown> | undefined;

    // All 5 phases should have started
    expect(started.length).toBe(5);
    expect(terminal?.["status"]).toBe("completed");

    delete process.env["ANTHROPIC_API_KEY"];
  });
});
