/**
 * Tests for #91 — live story bus events emitted by runner.ts:
 *   run.assistant.text, run.assistant.tool_use, run.assistant.tool_result,
 *   run.agent.spawned, run.phase.report
 *
 * Also covers the summarizeToolInput helper.
 *
 * Test IDs: T-U-91-1..T-U-91-15
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Mock } from "vitest";

// ─── Mock hook-bridge and sdk-adapter ────────────────────────────────────────

vi.mock("../runs/hook-bridge.js", () => ({
  buildHookBridge: vi.fn().mockImplementation(() => ({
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

import { RunRunner, summarizeToolInput } from "../runs/runner.js";
import { runSdkSession } from "../runs/sdk-adapter.js";
import { RunEventBus } from "../api/run-sse-bus.js";
import { RunControlQueue } from "../runs/control.js";
import type { RunsRepo } from "../runs/repo.js";
import type { Narrator } from "../runs/narrator.js";
import type { FlagRegistry } from "../runs/flag-registry.js";
import type { StartRunInput } from "../runs/runner.js";
import type {
  RunAssistantTextEvent,
  RunAssistantToolUseEvent,
  RunAssistantToolResultEvent,
  RunAgentSpawnedEvent,
  RunPhaseReportEvent,
} from "../api/run-sse-bus.js";

const mockRunSdkSession = runSdkSession as unknown as Mock;

// ─── Mock helpers ─────────────────────────────────────────────────────────────

function makeMockRepo(overrides: Partial<RunsRepo> = {}): RunsRepo {
  const phases = new Map<string, Record<string, unknown>>();
  const runStore = new Map<string, Record<string, unknown>>();

  return {
    getRun: vi.fn().mockImplementation(async (id: string) => {
      return runStore.get(id) ?? { id, shipGateConfirmed: true };
    }),
    createRun: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
      runStore.set(input["id"] as string, { ...input });
      return input;
    }),
    updateRunStatus: vi.fn().mockImplementation(async (id: string, status: string, fields?: Record<string, unknown>) => {
      const run = runStore.get(id) ?? {};
      runStore.set(id, { ...run, status, ...fields });
    }),
    setShipGateConfirmed: vi.fn().mockResolvedValue(undefined),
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
    setPhaseReport: vi.fn().mockResolvedValue(undefined),
    incrementPhaseOutputBytes: vi.fn().mockResolvedValue(undefined),
    incrementInjectionCount: vi.fn().mockResolvedValue({ injectionCount: 1 }),
    listPhasesByRun: vi.fn().mockImplementation(async () => Array.from(phases.values())),
    createQuestion: vi.fn().mockResolvedValue({ id: "rqn_01", status: "open", seq: 1n }),
    answerQuestion: vi.fn().mockResolvedValue({ status: "answered" }),
    getQuestion: vi.fn().mockResolvedValue(null),
    listOpenQuestions: vi.fn().mockResolvedValue([]),
    expireOverdueQuestions: vi.fn().mockResolvedValue(0),
    compareAndSetRunStatus: vi.fn().mockResolvedValue(true),
    appendNarration: vi.fn().mockResolvedValue({ id: "rn_01", seq: 1n }),
    listRunsByProject: vi.fn().mockResolvedValue([]),
    listNarrationFromSeq: vi.fn().mockResolvedValue([]),
    recordSecurityEvent: vi.fn().mockResolvedValue({}),
    setRunQaSkipped: vi.fn().mockResolvedValue(undefined),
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
    runId: "run_91_01",
    projectId: "proj_01",
    goal: "Build feature X",
    cwd: "/tmp/project",
    bundles: [],
    autoApprovePlan: true,
    skipQa: false,
    ...overrides,
  };
}

/** Build a mock SDK assistant message with content blocks. */
function makeAssistantMsg(
  content: Array<{ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }>
) {
  return { type: "assistant" as const, message: { content } };
}

/** Build a mock SDK user message (tool_result blocks). */
function makeUserMsg(
  toolResults: Array<{ tool_use_id: string; content: string; is_error?: boolean }>
) {
  return {
    type: "user" as const,
    message: {
      content: toolResults.map((r) => ({
        type: "tool_result",
        tool_use_id: r.tool_use_id,
        content: r.content,
        is_error: r.is_error ?? false,
      })),
    },
  };
}

/** Collect events by type from a run's bus channel. */
function collectEvents(bus: RunEventBus, runId: string) {
  const events: unknown[] = [];
  bus.subscribeRun(runId, (e) => events.push(e));
  return events;
}

/** Wait until a run.terminal or any run.phase.ended (failed) event fires. */
function waitForTerminal(bus: RunEventBus, runId: string, maxWaitMs = 3000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, maxWaitMs);
    bus.subscribeRun(runId, (e) => {
      const ev = e as unknown as Record<string, unknown>;
      if (ev["type"] === "run.terminal" || (ev["type"] === "run.phase.ended" && ev["status"] !== "completed")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

/** Wait until at least one run.phase.report event fires for the run. */
function waitForPhaseReport(bus: RunEventBus, runId: string, maxWaitMs = 3000): Promise<RunPhaseReportEvent | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), maxWaitMs);
    bus.subscribeRun(runId, (e) => {
      if ((e as unknown as Record<string, unknown>)["type"] === "run.phase.report") {
        clearTimeout(timer);
        resolve(e as unknown as RunPhaseReportEvent);
      }
    });
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("Runner #91 — live story events", () => {
  let runner: RunRunner;
  let bus: RunEventBus;
  let control: RunControlQueue;
  let repo: RunsRepo;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env["ANTHROPIC_API_KEY"] = "test-key-placeholder";
    bus = new RunEventBus();
    control = new RunControlQueue();
    repo = makeMockRepo();
    const narrator = makeMockNarrator();
    const flagRegistry = makeMockFlagRegistry();
    runner = new RunRunner({ repo, bus, control, narrator, flagRegistry });
  });

  afterEach(() => {
    control.reset();
    runner.destroy();
    delete process.env["ANTHROPIC_API_KEY"];
  });

  // ─── T-U-91-1: assistant text block → run.assistant.text ───────────────────

  it("T-U-91-1: assistant text block emits run.assistant.text with correct text", async () => {
    const runId = "run_91_t1";
    async function* session() {
      yield makeAssistantMsg([{ type: "text", text: "I will now implement the feature." }]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const events = collectEvents(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await waitForTerminal(bus, runId);

    const textEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.assistant.text"
    ) as RunAssistantTextEvent[];

    expect(textEvents.length).toBeGreaterThanOrEqual(1);
    const first = textEvents[0];
    expect(first.text).toBe("I will now implement the feature.");
    expect(first.runId).toBe(runId);
    expect(first.phaseId).toBeTruthy();
  });

  // ─── T-U-91-2: Read tool_use → run.assistant.tool_use with basename + groupKey ─

  it("T-U-91-2: Read tool_use emits run.assistant.tool_use with file basename and groupKey", async () => {
    const runId = "run_91_t2";
    async function* session() {
      yield makeAssistantMsg([
        {
          type: "tool_use",
          id: "toolu_read01",
          name: "Read",
          input: { file_path: "/repo/src/api/auth.ts" },
        },
      ]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const events = collectEvents(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await waitForTerminal(bus, runId);

    const toolUseEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.assistant.tool_use"
    ) as RunAssistantToolUseEvent[];

    expect(toolUseEvents.length).toBeGreaterThanOrEqual(1);
    const readEvent = toolUseEvents.find((e) => e.toolName === "Read");
    expect(readEvent).toBeDefined();
    expect(readEvent!.inputSummary).toBe("auth.ts");
    expect(readEvent!.groupKey).toMatch(/^read-burst-/);
    expect(readEvent!.toolUseId).toBe("toolu_read01");
  });

  // ─── T-U-91-3: Task tool_use → run.assistant.tool_use AND run.agent.spawned ──

  it("T-U-91-3: Task tool_use emits both run.assistant.tool_use and run.agent.spawned", async () => {
    const runId = "run_91_t3";
    async function* session() {
      yield makeAssistantMsg([
        {
          type: "tool_use",
          id: "toolu_task01",
          name: "Task",
          input: {
            subagent_type: "code-reviewer",
            description: "Review the auth module for security issues",
          },
        },
      ]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const events = collectEvents(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await waitForTerminal(bus, runId);

    const toolUseEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.assistant.tool_use"
    ) as RunAssistantToolUseEvent[];
    const spawnedEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.agent.spawned"
    ) as RunAgentSpawnedEvent[];

    // Must have BOTH
    expect(toolUseEvents.some((e) => e.toolName === "Task")).toBe(true);
    expect(spawnedEvents.length).toBeGreaterThanOrEqual(1);

    const spawned = spawnedEvents[0];
    expect(spawned.subagentType).toBe("code-reviewer");
    expect(spawned.taskDescription).toContain("Review the auth module");
    expect(spawned.toolUseId).toBe("toolu_task01");
  });

  // ─── T-U-91-4: tool_result → run.assistant.tool_result with truncated preview ─

  it("T-U-91-4: tool_result emits run.assistant.tool_result with truncated preview", async () => {
    const runId = "run_91_t4";
    const longResult = "x".repeat(500);
    async function* session() {
      yield makeAssistantMsg([
        { type: "tool_use", id: "toolu_r1", name: "Read", input: { file_path: "/repo/foo.ts" } },
      ]);
      yield makeUserMsg([{ tool_use_id: "toolu_r1", content: longResult }]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const events = collectEvents(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await waitForTerminal(bus, runId);

    const resultEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.assistant.tool_result"
    ) as RunAssistantToolResultEvent[];

    expect(resultEvents.length).toBeGreaterThanOrEqual(1);
    const first = resultEvents[0];
    expect(first.toolUseId).toBe("toolu_r1");
    expect(first.ok).toBe(true);
    expect(first.resultPreview).toBeDefined();
    expect(first.resultPreview!.length).toBeLessThanOrEqual(200);
  });

  // ─── T-U-91-5: error tool_result → ok=false ─────────────────────────────────

  it("T-U-91-5: error tool_result sets ok=false", async () => {
    const runId = "run_91_t5";
    async function* session() {
      yield makeAssistantMsg([
        { type: "tool_use", id: "toolu_err1", name: "Bash", input: { command: "exit 1" } },
      ]);
      yield makeUserMsg([{ tool_use_id: "toolu_err1", content: "command failed", is_error: true }]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const events = collectEvents(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await waitForTerminal(bus, runId);

    const resultEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.assistant.tool_result"
    ) as RunAssistantToolResultEvent[];

    const errResult = resultEvents.find((e) => e.toolUseId === "toolu_err1");
    expect(errResult).toBeDefined();
    expect(errResult!.ok).toBe(false);
  });

  // ─── T-U-91-6: phase report emitted at phase end ─────────────────────────────

  it("T-U-91-6: run.phase.report is emitted at the end of a clean phase", async () => {
    const runId = "run_91_t6";
    async function* session() {
      yield makeAssistantMsg([
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/src/a.ts" } },
        { type: "tool_use", id: "t2", name: "Write", input: { file_path: "/repo/src/b.ts" } },
        { type: "tool_use", id: "t3", name: "Bash", input: { command: "pnpm test" } },
      ]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const reportPromise = waitForPhaseReport(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    const report = await reportPromise;

    expect(report).not.toBeNull();
    expect(report!.type).toBe("run.phase.report");
    expect(report!.runId).toBe(runId);
    expect(report!.report.filesWritten).toContain("/repo/src/b.ts");
    expect(report!.report.filesRead).toBeGreaterThanOrEqual(1);
    expect(report!.report.bashCommands).toBeGreaterThanOrEqual(1);
  });

  // ─── T-U-91-7: phase report persisted via setPhaseReport ─────────────────────

  it("T-U-91-7: setPhaseReport is called with the PhaseReport on clean phase end", async () => {
    const runId = "run_91_t7";
    async function* session() {
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const reportPromise = waitForPhaseReport(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await reportPromise;

    expect(repo.setPhaseReport).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ filesWritten: expect.any(Array), bashCommands: expect.any(Number) })
    );
  });

  // ─── T-U-91-8: agents spawned tracked in phase report ────────────────────────

  it("T-U-91-8: agents spawned via Task appear in phase report agentsSpawned", async () => {
    const runId = "run_91_t8";
    async function* session() {
      yield makeAssistantMsg([
        {
          type: "tool_use",
          id: "toolu_t8",
          name: "Task",
          input: { subagent_type: "qa-agent", description: "Run full test suite" },
        },
      ]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const reportPromise = waitForPhaseReport(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    const report = await reportPromise;

    expect(report!.report.agentsSpawned).toHaveLength(1);
    expect(report!.report.agentsSpawned[0]).toMatchObject({
      subagentType: "qa-agent",
      description: expect.stringContaining("Run full test suite"),
    });
  });

  // ─── T-U-91-9: Glob uses read-burst groupKey ─────────────────────────────────

  it("T-U-91-9: Glob tool_use has groupKey=read-burst-<phaseId>", async () => {
    const runId = "run_91_t9";
    async function* session() {
      yield makeAssistantMsg([
        { type: "tool_use", id: "t_glob", name: "Glob", input: { pattern: "**/*.ts" } },
      ]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const events = collectEvents(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await waitForTerminal(bus, runId);

    const globEvent = (events as RunAssistantToolUseEvent[]).find(
      (e) => e.type === "run.assistant.tool_use" && e.toolName === "Glob"
    );
    expect(globEvent).toBeDefined();
    expect(globEvent!.groupKey).toMatch(/^read-burst-/);
  });

  // ─── T-U-91-10: Bash has no groupKey ─────────────────────────────────────────

  it("T-U-91-10: Bash tool_use has groupKey=null (not collapsible)", async () => {
    const runId = "run_91_t10";
    async function* session() {
      yield makeAssistantMsg([
        { type: "tool_use", id: "t_bash", name: "Bash", input: { command: "ls -la" } },
      ]);
      yield { type: "result", subtype: "success" };
    }
    mockRunSdkSession.mockImplementation(() => session());

    const events = collectEvents(bus, runId);
    await runner.startRun(makeRunInput({ runId, autoApprovePlan: true }));
    await waitForTerminal(bus, runId);

    const bashEvent = (events as RunAssistantToolUseEvent[]).find(
      (e) => e.type === "run.assistant.tool_use" && e.toolName === "Bash"
    );
    expect(bashEvent).toBeDefined();
    expect(bashEvent!.groupKey).toBeNull();
  });
});

// ─── Unit tests for summarizeToolInput ────────────────────────────────────────

describe("summarizeToolInput", () => {
  it("T-U-91-11: Read returns file basename", () => {
    expect(summarizeToolInput("Read", { file_path: "/repo/src/api/auth.py" })).toBe("auth.py");
  });

  it("T-U-91-12: Write returns file basename", () => {
    expect(summarizeToolInput("Write", { file_path: "/repo/components/Navbar.tsx" })).toBe("Navbar.tsx");
  });

  it("T-U-91-13: Bash returns first 80 chars of command (newlines collapsed)", () => {
    const cmd = "cd /repo\npnpm install\npnpm build";
    const summary = summarizeToolInput("Bash", { command: cmd });
    expect(summary).not.toContain("\n");
    expect(summary.length).toBeLessThanOrEqual(80);
    expect(summary).toContain("cd /repo");
  });

  it("T-U-91-14: Glob returns pattern", () => {
    expect(summarizeToolInput("Glob", { pattern: "**/*.tsx" })).toBe("**/*.tsx");
  });

  it("T-U-91-15: Grep returns pattern in path", () => {
    const result = summarizeToolInput("Grep", { pattern: "useAuth", path: "src/" });
    expect(result).toContain("useAuth");
    expect(result).toContain("src/");
  });

  it("T-U-91-16: Task returns subagent_type + description", () => {
    const result = summarizeToolInput("Task", {
      subagent_type: "frontend",
      description: "Build the login form with validation",
    });
    expect(result).toContain("frontend");
    expect(result).toContain("Build the login form");
  });

  it("T-U-91-17: unknown tool returns key list", () => {
    const result = summarizeToolInput("UnknownTool", { foo: 1, bar: 2 });
    expect(result).toContain("foo");
    expect(result).toContain("bar");
  });

  it("T-U-91-18: Edit returns file basename", () => {
    expect(summarizeToolInput("Edit", { file_path: "/repo/lib/utils.ts" })).toBe("utils.ts");
  });
});
