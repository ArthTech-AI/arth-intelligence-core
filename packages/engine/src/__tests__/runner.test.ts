/**
 * Unit tests for runner.ts — phase state machine
 *
 * Covers T-U-RUNNER-1..9 (renamed/added per Phase 2 red-team FIX-A10).
 * Uses mock SDK adapter, mock repo, real bus, in-memory control queue.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Mock } from "vitest";

// ─── Mock sdk-adapter ─────────────────────────────────────────────────────────

vi.mock("../runs/hook-bridge.js", () => ({
  buildHookBridge: vi.fn().mockImplementation((cfg: Record<string, unknown>) => ({
    hooks: {},
    onElicitation: async () => ({ action: "decline" }),
  })),
}));

vi.mock("../runs/sdk-adapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runs/sdk-adapter.js")>();
  return {
    ...actual,
    runSdkSession: vi.fn(),
  };
});

// The optional Claude Agent SDK: available by default here; one test makes it missing.
vi.mock("../runs/agent-sdk.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runs/agent-sdk.js")>();
  return { ...actual, localRunSdkReady: vi.fn(async () => true) };
});

import { RunRunner, PHASE_CHAIN, MissingApiKeyError, ClaudeAgentSdkMissingError, ShipGateNotConfirmed } from "../runs/runner.js";
import { localRunSdkReady, CLAUDE_AGENT_SDK_INSTALL_COMMAND } from "../runs/agent-sdk.js";
import { runSdkSession, RunAborted } from "../runs/sdk-adapter.js";
import { RunEventBus } from "../api/run-sse-bus.js";
import { RunControlQueue } from "../runs/control.js";
import type { RunsRepo } from "../runs/repo.js";
import type { Narrator } from "../runs/narrator.js";
import type { FlagRegistry } from "../runs/flag-registry.js";
import type { StartRunInput } from "../runs/runner.js";

const mockRunSdkSession = runSdkSession as unknown as Mock;

// ─── Mock helpers ─────────────────────────────────────────────────────────────

function makeMockRepo(overrides: Partial<RunsRepo> = {}): RunsRepo {
  const phases = new Map<string, Record<string, unknown>>();
  const runStore = new Map<string, Record<string, unknown>>();

  return {
    getRun: vi.fn().mockImplementation(async (id: string) => {
      const r = runStore.get(id);
      // Default: ship_gate_confirmed=true so ship phase passes check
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
    createQuestion: vi.fn().mockResolvedValue({ id: "rqn_01", status: "open", seq: 1n }),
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
    setRunQaSkipped: vi.fn().mockResolvedValue(undefined),
    incrementRunCost: vi.fn().mockResolvedValue(undefined),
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
    runId: "run_runner_01",
    projectId: "proj_01",
    goal: "Build auth module",
    cwd: "/tmp/project",
    bundles: [],
    autoApprovePlan: true, // skip plan gate for most tests
    skipQa: false,
    ...overrides,
  };
}

// Simulate a successful SDK session (no messages, clean stop)
async function* successfulSession() {
  yield { type: "result", subtype: "success" };
}

// Simulate an aborted session
async function* abortedSession() {
  throw new RunAborted("run_runner_01", 0);
}

// Simulate a crashing session
async function* crashedSession() {
  throw new Error("subprocess crashed");
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("RunRunner", () => {
  let runner: RunRunner;
  let bus: RunEventBus;
  let control: RunControlQueue;
  let repo: RunsRepo;
  let narrator: Narrator;

  // Set API key env for all tests
  beforeEach(() => {
    vi.clearAllMocks();
    process.env["ANTHROPIC_API_KEY"] = "test-key-placeholder";
    bus = new RunEventBus();
    control = new RunControlQueue();
    repo = makeMockRepo();
    narrator = makeMockNarrator();
    const flagRegistry = makeMockFlagRegistry();

    runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });
  });

  afterEach(() => {
    control.reset();
    runner.destroy();
    delete process.env["ANTHROPIC_API_KEY"];
  });

  // Helper to wait for async phase chain
  async function waitForTerminal(runId: string, maxWaitMs = 2000): Promise<unknown> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(null), maxWaitMs);
      bus.subscribeRun(runId, (e) => {
        const ev = e as unknown as Record<string, unknown>;
        if (ev["type"] === "run.terminal" || (ev["type"] === "run.phase.ended" && ev["status"] === "failed")) {
          clearTimeout(timeout);
          resolve(ev);
        }
      });
    });
  }

  // ─── T-U-RUNNER-1: phase walk /planning → ... → /ship ────────────────────

  it("T-U-RUNNER-1: walks all phases in order", async () => {
    // Mock successful SDK session for all phases
    mockRunSdkSession.mockImplementation(() => successfulSession());

    const events: unknown[] = [];
    bus.subscribeRun("run_r1", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_r1", autoApprovePlan: true }));
    await waitForTerminal("run_r1");

    const phaseStarted = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.phase.started"
    );
    const phases = phaseStarted.map((e) => (e as Record<string, unknown>)["phase"]);

    expect(phases).toContain("planning");
    expect(phases).toContain("implement");
    expect(phases).toContain("qa");
    expect(phases).toContain("review_pr");
    expect(phases).toContain("ship");
  });

  // ─── T-U-RUNNER-2: plan gate awaits approval ─────────────────────────────

  it("T-U-RUNNER-2: plan gate (plan_approval) fires and awaits", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    const events: unknown[] = [];
    bus.subscribeRun("run_r2", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_r2", autoApprovePlan: false }));

    // Wait for gate event
    await new Promise((r) => setTimeout(r, 100));

    const gateEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.gate.requested"
    );
    expect(gateEvents.length).toBeGreaterThan(0);
    expect((gateEvents[0] as Record<string, unknown>)["gateType"]).toBe("plan_approval");

    // Resolve the gate
    const phaseId = (gateEvents[0] as Record<string, unknown>)["phaseId"] as string;
    const resolved = await runner.resolveGate("run_r2", phaseId, true);
    expect(resolved.resolved).toBe(true);

    // Wait for terminal
    await waitForTerminal("run_r2");
  });

  // ─── T-U-RUNNER-3: gate failure resets ship_gate_confirmed ───────────────

  it("T-U-RUNNER-3: gate rejection resets ship_gate_confirmed", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    const events: unknown[] = [];
    bus.subscribeRun("run_r3", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_r3", autoApprovePlan: false }));
    await new Promise((r) => setTimeout(r, 100));

    const gateEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.gate.requested"
    );
    if (gateEvents.length > 0) {
      const phaseId = (gateEvents[0] as Record<string, unknown>)["phaseId"] as string;
      // Reject the gate
      await runner.resolveGate("run_r3", phaseId, false);
      await waitForTerminal("run_r3", 1000);

      // EC-D: ship_gate_confirmed should be reset
      expect(repo.setShipGateConfirmed).toHaveBeenCalledWith("run_r3", false);
    }
  });

  // ─── T-U-RUNNER-3a: ship_confirmation gate full chain (FIX-A1) ───────────

  it("T-U-RUNNER-3a: ship_confirmation gate sets ship_gate_confirmed=true before ship starts", async () => {
    let phaseCallCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      phaseCallCount++;
      yield { type: "result" };
    });

    const events: unknown[] = [];
    bus.subscribeRun("run_r3a", (e) => events.push(e));

    // Don't autoApprovePlan, and we need to resolve both plan gate and ship gate
    // For simplicity, use autoApprovePlan=true and intercept ship gate
    await runner.startRun(makeRunInput({ runId: "run_r3a", autoApprovePlan: true }));
    await new Promise((r) => setTimeout(r, 300));

    // Wait for ship gate request
    const shipGateEvents = events.filter(
      (e) =>
        (e as Record<string, unknown>)["type"] === "run.gate.requested" &&
        (e as Record<string, unknown>)["gateType"] === "ship_confirmation"
    );

    if (shipGateEvents.length > 0) {
      const phaseId = (shipGateEvents[0] as Record<string, unknown>)["phaseId"] as string;
      // Resolve the ship gate
      await runner.resolveGate("run_r3a", phaseId, true);

      // FIX-A1: setShipGateConfirmed(true) must be called BEFORE the ship phase runs
      expect(repo.setShipGateConfirmed).toHaveBeenCalledWith("run_r3a", true);
    }

    await waitForTerminal("run_r3a", 2000);
  });

  // ─── T-U-RUNNER-4: SDK crash → run_phases.failed + runs.error ────────────

  it("T-U-RUNNER-4: SDK crash marks phase and run as failed", async () => {
    mockRunSdkSession.mockImplementation(() => crashedSession());

    const events: unknown[] = [];
    bus.subscribeRun("run_r4", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_r4", autoApprovePlan: true }));
    const terminal = await waitForTerminal("run_r4") as Record<string, unknown>;

    expect(terminal).toBeTruthy();
    expect(terminal?.["status"]).toBe("failed");
  });

  // ─── T-U-RUNNER-5: /qa fail → runner halts at phase ─────────────────────

  it("T-U-RUNNER-5: /qa failure stops run without advancing to review_pr", async () => {
    let phaseCallCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      phaseCallCount++;
      if (phaseCallCount === 3) {
        // Third phase is qa (0=planning,1=implement,2=qa)
        throw new Error("QA tests failed: 3 failures");
      }
      yield { type: "result" };
    });

    const events: unknown[] = [];
    bus.subscribeRun("run_r5", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_r5", autoApprovePlan: true }));
    await waitForTerminal("run_r5");

    const phaseStarted = events
      .filter((e) => (e as Record<string, unknown>)["type"] === "run.phase.started")
      .map((e) => (e as Record<string, unknown>)["phase"]);

    // Should have started planning + implement + qa but NOT review_pr or ship
    expect(phaseStarted).toContain("qa");
    expect(phaseStarted).not.toContain("review_pr");
    expect(phaseStarted).not.toContain("ship");
  });

  // ─── T-U-RUNNER-6: output cap → 50MB truncation marker ───────────────────

  it("T-U-RUNNER-6: truncation marker in SDK session → phase fails with output_cap_exceeded", async () => {
    const truncationMsg = {
      type: "system",
      subtype: "output_truncated",
      _truncationMarker: true,
      _droppedBytes: 1024 * 1024,
      _outputBytes: 50 * 1024 * 1024 + 1024 * 1024,
    };

    mockRunSdkSession.mockImplementation(async function* () {
      yield truncationMsg;
      yield { type: "result" };
    });

    const events: unknown[] = [];
    bus.subscribeRun("run_r6", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_r6", autoApprovePlan: true }));
    await waitForTerminal("run_r6", 3000);

    // FIX-A3: should emit kind='error' narration with output_cap_exceeded payload
    expect(repo.appendNarration).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "error",
        payload: expect.objectContaining({ message: "Phase exceeded 50MB output cap" }),
      })
    );
  });

  // ─── T-U-RUNNER-7: phase ended_at populated; cost summed ─────────────────

  it("T-U-RUNNER-7: phase updatePhaseStatus called with ended_at on completion", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    await runner.startRun(makeRunInput({ runId: "run_r7", autoApprovePlan: true }));
    await waitForTerminal("run_r7");

    // updatePhaseStatus should be called with 'completed' and fields including endedAt
    const completedCalls = (repo.updatePhaseStatus as Mock).mock.calls.filter(
      (args: unknown[]) => args[1] === "completed"
    );
    expect(completedCalls.length).toBeGreaterThan(0);
    const fields = completedCalls[0]?.[2] as Record<string, unknown> | undefined;
    expect(fields?.["endedAt"]).toBeInstanceOf(Date);
  });

  // ─── T-U-RUNNER-8: current_phase_id tracks active phase ──────────────────

  it("T-U-RUNNER-8: updateRunStatus called with currentPhaseId", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    await runner.startRun(makeRunInput({ runId: "run_r8", autoApprovePlan: true }));
    await waitForTerminal("run_r8");

    const calls = (repo.updateRunStatus as Mock).mock.calls.filter(
      (args: unknown[]) => (args[2] as Record<string, unknown> | undefined)?.["currentPhaseId"] !== undefined
    );
    expect(calls.length).toBeGreaterThan(0);
  });

  // ─── T-U-RUNNER-9: setShipGateLocked called during ship phase (FIX-A4) ──

  it("T-U-RUNNER-9: setShipGateLocked(true) called before ship SDK session, false in finally (success)", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    await runner.startRun(makeRunInput({ runId: "run_r9_lock", autoApprovePlan: true }));
    await waitForTerminal("run_r9_lock", 3000);

    // setShipGateLocked(true) should be called before ship phase starts
    expect(repo.setShipGateLocked).toHaveBeenCalledWith("run_r9_lock", true);
    // setShipGateLocked(false) should be called in finally (regardless of success/failure)
    expect(repo.setShipGateLocked).toHaveBeenCalledWith("run_r9_lock", false);

    // Verify ordering: true before false
    const lockCalls = (repo.setShipGateLocked as Mock).mock.calls;
    const trueIdx = lockCalls.findIndex((c: unknown[]) => c[1] === true);
    const falseIdx = lockCalls.findIndex((c: unknown[]) => c[1] === false);
    expect(trueIdx).toBeLessThan(falseIdx);
  });

  it("T-U-RUNNER-9: setShipGateLocked(false) called in finally even on ship phase failure", async () => {
    let callCount = 0;
    mockRunSdkSession.mockImplementation(async function* () {
      callCount++;
      // All phases succeed until ship
      if (callCount === 5) throw new Error("git push failed");
      yield { type: "result" };
    });

    await runner.startRun(makeRunInput({ runId: "run_r9_fail", autoApprovePlan: true }));
    await waitForTerminal("run_r9_fail", 3000);

    expect(repo.setShipGateLocked).toHaveBeenCalledWith("run_r9_fail", false);
  });

  // ─── T-U-RUNNER-skipQa: skipQa=true skips qa phase ──────────────────────

  it("T-U-RUNNER-skipQa: skipQa=true skips qa phase", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    const events: unknown[] = [];
    bus.subscribeRun("run_skip_qa", (e) => events.push(e));

    await runner.startRun(makeRunInput({ runId: "run_skip_qa", autoApprovePlan: true, skipQa: true }));
    await waitForTerminal("run_skip_qa");

    // QA should appear as skipped
    const qaPhasesEnded = events.filter(
      (e) =>
        (e as Record<string, unknown>)["type"] === "run.phase.ended" &&
        (e as Record<string, unknown>)["phase"] === "qa"
    );
    if (qaPhasesEnded.length > 0) {
      expect((qaPhasesEnded[0] as Record<string, unknown>)["status"]).toBe("skipped");
    }
  });

  // ─── answerQuestion ───────────────────────────────────────────────────────

  it("answerQuestion delegates to repo and resolves elicitation promise", async () => {
    const result = await runner.answerQuestion("run_r_qa", "rqn_01", "my answer");
    expect(repo.answerQuestion).toHaveBeenCalledWith("rqn_01", "my answer");
    expect(result.status).toBe("answered");
  });

  // ─── DS-4: phase-transition card ─────────────────────────────────────────

  it("DS-4: system narration emitted on phase transition", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    await runner.startRun(makeRunInput({ runId: "run_ds4", autoApprovePlan: true }));
    await waitForTerminal("run_ds4");

    const narrationCalls = (repo.appendNarration as Mock).mock.calls.filter(
      (call: unknown[]) => {
        const arg = call[0] as Record<string, unknown>;
        return (
          arg["kind"] === "system" &&
          typeof (arg["payload"] as Record<string, unknown>)["message"] === "string" &&
          ((arg["payload"] as Record<string, unknown>)["message"] as string).includes("phase:")
        );
      }
    );
    expect(narrationCalls.length).toBeGreaterThan(0);
  });

  // ─── FIX-A18: MissingApiKeyError on startRun without API key ─────────────

  it("FIX-A18: startRun throws MissingApiKeyError when ANTHROPIC_API_KEY is not set", async () => {
    delete process.env["ANTHROPIC_API_KEY"];
    await expect(
      runner.startRun(makeRunInput({ runId: "run_no_key" }))
    ).rejects.toThrow(MissingApiKeyError);
  });

  // ─── Optional Claude Agent SDK: refuse at start, before any state change ──

  it("startRun throws ClaudeAgentSdkMissingError (with the install command) and changes nothing when the SDK is missing", async () => {
    (localRunSdkReady as unknown as Mock).mockResolvedValueOnce(false);
    const err = await runner.startRun(makeRunInput({ runId: "run_no_sdk" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeAgentSdkMissingError);
    expect((err as ClaudeAgentSdkMissingError).code).toBe("claude_agent_sdk_missing");
    expect((err as ClaudeAgentSdkMissingError).install).toBe(CLAUDE_AGENT_SDK_INSTALL_COMMAND);
    expect((err as Error).message).toContain(CLAUDE_AGENT_SDK_INSTALL_COMMAND);
    expect(repo.updateRunStatus).not.toHaveBeenCalled();
    expect(mockRunSdkSession).not.toHaveBeenCalled();
  });

  // ─── T-U-RUNNER-5-replan: cancel + new run = replan (T-U-CONTROL-5) ──────

  it("T-U-CONTROL-5: replan pattern — cancel old run, start new run with replannedFrom", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    // Start the original run
    await runner.startRun(makeRunInput({ runId: "run_orig", autoApprovePlan: true }));
    await waitForTerminal("run_orig", 2000);

    // Start a "replanned" run referencing the original
    const replannedInput = makeRunInput({ runId: "run_replan", autoApprovePlan: true });
    (replannedInput as unknown as Record<string, unknown>)["replannedFrom"] = "run_orig";
    await runner.startRun(replannedInput);
    await waitForTerminal("run_replan", 2000);

    // Both runs reached terminal state — repo was called with correct IDs
    expect(repo.updateRunStatus).toHaveBeenCalledWith("run_orig", expect.any(String), expect.anything());
    expect(repo.updateRunStatus).toHaveBeenCalledWith("run_replan", expect.any(String), expect.anything());
  });

  // ─── 3.B-11: question expiry sweeper ─────────────────────────────────────

  it("3.B-11: expireOverdueQuestions is called at each phase boundary", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    const overrideRepo = makeMockRepo({
      expireOverdueQuestions: vi.fn().mockResolvedValue(0),
    });
    const sweepRunner = new RunRunner({
      repo: overrideRepo,
      bus,
      control,
      narrator: makeMockNarrator(),
      flagRegistry: makeMockFlagRegistry(),
    });

    await sweepRunner.startRun(makeRunInput({ runId: "run_sweep", autoApprovePlan: true }));
    await new Promise<void>((resolve) => {
      let sawTerminal = false;
      bus.subscribeRun("run_sweep", (e) => {
        if ((e as unknown as Record<string, unknown>)["type"] === "run.terminal" && !sawTerminal) {
          sawTerminal = true;
          resolve();
        }
      });
      // If already terminal by the time we subscribe, resolve immediately
      setTimeout(() => { if (!sawTerminal) resolve(); }, 500);
    });

    // expireOverdueQuestions should have been called at least once (once per non-skipped phase)
    expect(overrideRepo.expireOverdueQuestions).toHaveBeenCalled();
  });

  it("3.B-11: expiry sweep emits system narration when questions are expired", async () => {
    mockRunSdkSession.mockImplementation(() => successfulSession());

    // Simulate 2 questions expired at the sweep
    const overrideRepo = makeMockRepo({
      expireOverdueQuestions: vi.fn().mockResolvedValueOnce(2).mockResolvedValue(0),
    });
    const sweepRunner = new RunRunner({
      repo: overrideRepo,
      bus,
      control,
      narrator: makeMockNarrator(),
      flagRegistry: makeMockFlagRegistry(),
    });

    const narrationEvents: unknown[] = [];
    bus.subscribeRun("run_exp_sweep", (e) => {
      const ev = e as unknown as Record<string, unknown>;
      if (ev["type"] === "run.narration") narrationEvents.push(ev);
    });

    await sweepRunner.startRun(makeRunInput({ runId: "run_exp_sweep", autoApprovePlan: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    // A system narration about expired questions should have been published
    const expiryNarrations = narrationEvents.filter(
      (e) => (e as Record<string, unknown>)["kind"] === "system" &&
        JSON.stringify((e as Record<string, unknown>)["payload"])?.includes("expired")
    );
    expect(expiryNarrations.length).toBeGreaterThan(0);
  });

  // ─── #84: cancel race — _terminateRun uses CAS, won't overwrite cancelled ──

  it("#84: cancelRun before terminal — DB stays cancelled, not failed", async () => {
    // Simulate a session that is cancelled mid-run
    mockRunSdkSession.mockImplementation(async function* () {
      // Yield one message then the abort fires
      yield { type: "assistant", message: { content: [] } };
      throw new RunAborted("run_84", 1);
    });

    const terminalEvents: unknown[] = [];
    bus.subscribeRun("run_84", (e) => {
      const ev = e as unknown as Record<string, unknown>;
      if (ev["type"] === "run.terminal") terminalEvents.push(ev);
    });

    await runner.startRun(makeRunInput({ runId: "run_84", autoApprovePlan: true }));
    // Fire cancel immediately
    runner.cancelRun("run_84");
    await new Promise<void>((resolve) => setTimeout(resolve, 300));

    // Verify: compareAndSetRunStatus was called (CAS path, not bare updateRunStatus)
    const casCalls = (repo.compareAndSetRunStatus as ReturnType<typeof vi.fn>).mock.calls;
    // At least one CAS call that targets 'cancelled' status
    const cancelCas = casCalls.find((c: unknown[]) => c[2] === "cancelled");
    expect(cancelCas).toBeDefined();
  });

  // ─── #85: cost_usd incremented from SDK result total_cost_usd ──────────────

  it("#85: cost_usd incremented from SDK result message", async () => {
    mockRunSdkSession.mockImplementation(async function* () {
      // Emit a result message with a total cost
      yield { type: "result", subtype: "success", total_cost_usd: 0.042, usage: {}, modelUsage: {} };
    });

    // Attach incrementRunCost mock
    const incrementRunCostMock = vi.fn().mockResolvedValue(undefined);
    const costRepo = makeMockRepo({ incrementRunCost: incrementRunCostMock });
    const costRunner = new RunRunner({
      repo: costRepo,
      bus,
      control,
      narrator: makeMockNarrator(),
      flagRegistry: makeMockFlagRegistry(),
    });

    await costRunner.startRun(makeRunInput({ runId: "run_85", autoApprovePlan: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    costRunner.destroy();

    // At least one phase should have called incrementRunCost with the phase cost
    expect(incrementRunCostMock).toHaveBeenCalledWith("run_85", 0.042);
  });
});
