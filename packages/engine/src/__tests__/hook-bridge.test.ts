/**
 * Unit tests for hook-bridge.ts
 *
 * Uses live hook payloads from __fixtures__/skills/raw-mode-hooks.json.
 * Covers all 6 hook types + unknown-event passthrough as system narration.
 *
 * Per AD-3: NEVER tests Elicitation hook (only onElicitation callback).
 *
 * Phase 2 additions:
 *   T-U-HOOK-unknown: unknown hook event type handled gracefully
 *   FIX-A12: Notification sanitizes NUL bytes
 *   FIX-A16: onElicitation maps schema → choices when schema is present
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHookBridge, sanitizeUtf8 } from "../runs/hook-bridge.js";
import { RunEventBus } from "../api/run-sse-bus.js";
import type { RunsRepo } from "../runs/repo.js";
import type { HookBridgeConfig, ElicitationResolver } from "../runs/hook-bridge.js";
import rawHooks from "../runs/__fixtures__/skills/raw-mode-hooks.json" assert { type: "json" };

// ─── Mock repo ────────────────────────────────────────────────────────────────

function makeMockRepo(): RunsRepo {
  return {
    createQuestion: vi.fn().mockResolvedValue({ id: "rqn_test", status: "open", seq: 1n }),
    answerQuestion: vi.fn().mockResolvedValue({ status: "answered" }),
    appendNarration: vi.fn().mockResolvedValue({ id: "rn_test", seq: 1n }),
    createRun: vi.fn(),
    getRun: vi.fn(),
    listRunsByProject: vi.fn(),
    updateRunStatus: vi.fn().mockResolvedValue(undefined),
    setShipGateConfirmed: vi.fn(),
    setShipGateLocked: vi.fn(),
    createPhase: vi.fn(),
    updatePhaseStatus: vi.fn(),
    setPhaseSessionId: vi.fn().mockResolvedValue(undefined),
    appendPhaseNarrator: vi.fn(),
    incrementPhaseOutputBytes: vi.fn(),
    incrementInjectionCount: vi.fn(),
    listPhasesByRun: vi.fn(),
    listOpenQuestions: vi.fn(),
    listNarrationFromSeq: vi.fn(),
  } as unknown as RunsRepo;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("buildHookBridge", () => {
  let bus: RunEventBus;
  let repo: RunsRepo;
  let events: unknown[];
  const runId = "run_hb_01";
  const phaseId = "rph_hb_01";

  beforeEach(() => {
    bus = new RunEventBus();
    repo = makeMockRepo();
    events = [];
    bus.subscribeRun(runId, (e) => events.push(e));
  });

  function makeCfg(overrides: Partial<HookBridgeConfig> = {}): HookBridgeConfig {
    const resolver: ElicitationResolver = {
      openQuestion: vi.fn().mockResolvedValue("test answer"),
    };
    return {
      runId,
      getCurrentPhaseId: () => phaseId,
      bus,
      repo,
      elicitationResolver: resolver,
      ...overrides,
    };
  }

  it("returns hooks and onElicitation (never Elicitation hook)", () => {
    const { hooks, onElicitation } = buildHookBridge(makeCfg());
    expect(hooks).toBeDefined();
    expect(typeof onElicitation).toBe("function");
    // ATTACK-7: Elicitation hook must NOT be registered
    expect((hooks as Record<string, unknown>)?.["Elicitation"]).toBeUndefined();
  });

  it("PreToolUse hook → emits run.tool.event (pre_tool_use)", async () => {
    const { hooks } = buildHookBridge(makeCfg());
    const preHook = rawHooks.find((h) => h.hook_event_name === "PreToolUse");
    expect(preHook).toBeDefined();

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    const preToolUseCallbacks = hooksRecord["PreToolUse"];
    expect(preToolUseCallbacks).toBeDefined();

    await preToolUseCallbacks[0].hooks[0](preHook!.payload);

    const toolEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.tool.event"
    );
    expect(toolEvents).toHaveLength(1);
    const evt = toolEvents[0] as Record<string, unknown>;
    expect(evt["subtype"]).toBe("pre_tool_use");
    expect(evt["toolName"]).toBe("Write");
    expect(evt["runId"]).toBe(runId);
  });

  it("PostToolUse hook → emits run.tool.event (post_tool_use)", async () => {
    const onToolEvent = vi.fn();
    const { hooks } = buildHookBridge(makeCfg({ onToolEvent }));
    const postHook = rawHooks.find((h) => h.hook_event_name === "PostToolUse");
    expect(postHook).toBeDefined();

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    await hooksRecord["PostToolUse"][0].hooks[0](postHook!.payload);

    const toolEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.tool.event"
    );
    expect(toolEvents).toHaveLength(1);
    expect((toolEvents[0] as Record<string, unknown>)["subtype"]).toBe("post_tool_use");

    // Narrator notified (AD-6)
    expect(onToolEvent).toHaveBeenCalledOnce();
    const toolArg = onToolEvent.mock.calls[0][0] as Record<string, unknown>;
    expect(toolArg["toolName"]).toBe("Write");
    expect(toolArg["kind"]).toBe("post_tool_use");
  });

  it("PostToolUse hook — tool_response is a JSON object (Phase 0 finding)", async () => {
    const { hooks } = buildHookBridge(makeCfg());
    const postHook = rawHooks.find((h) => h.hook_event_name === "PostToolUse");

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    await hooksRecord["PostToolUse"][0].hooks[0](postHook!.payload);

    const toolEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.tool.event"
    );
    const hookPayload = (toolEvents[0] as Record<string, unknown>)["hookPayload"] as Record<string, unknown>;
    // tool_response should be an object, not a string
    expect(typeof hookPayload["tool_response"]).toBe("object");
    expect(hookPayload["tool_response"]).not.toBe("[object Object]");
  });

  it("Stop hook → notifies onStop callback", async () => {
    const onStop = vi.fn();
    const { hooks } = buildHookBridge(makeCfg({ onStop }));
    const stopHook = rawHooks.find((h) => h.hook_event_name === "Stop");
    expect(stopHook).toBeDefined();

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    await hooksRecord["Stop"][0].hooks[0](stopHook!.payload);

    expect(onStop).toHaveBeenCalledOnce();
    // Also emits system narration with last assistant message
    const narrations = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.narration"
    );
    expect(narrations.length).toBeGreaterThan(0);
  });

  it("#80: Stop hook → also calls onSessionId (reliable fallback for session_id capture)", async () => {
    // Stop fires at natural phase completion (Phase 0 confirmed).
    // SessionStart fires unreliably on short headless sessions.
    // Fix: Stop is now the primary session_id capture path.
    const onSessionId = vi.fn();
    const onStop = vi.fn();
    const { hooks } = buildHookBridge(makeCfg({ onSessionId, onStop }));
    const stopHook = rawHooks.find((h) => h.hook_event_name === "Stop");
    expect(stopHook?.payload.session_id).toBeDefined(); // fixture must have session_id

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    await hooksRecord["Stop"][0].hooks[0](stopHook!.payload);

    // Both callbacks must have fired
    expect(onStop).toHaveBeenCalledOnce();
    expect(onSessionId).toHaveBeenCalledWith(stopHook!.payload.session_id);
  });

  it("SessionStart hook → notifies onSessionId callback with session_id", async () => {
    const onSessionId = vi.fn().mockImplementation(async (sessionId: string) => {
      // Simulate what runner does: stamp phase session_id
      await repo.setPhaseSessionId(phaseId, sessionId);
    });
    const { hooks } = buildHookBridge(makeCfg({ onSessionId }));

    const sessionStartPayload = {
      session_id: "sess_test_123",
      hook_event_name: "SessionStart",
      transcript_path: "/tmp/transcript",
      cwd: "/tmp/project",
      source: "startup",
    };

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>>;
    await hooksRecord["SessionStart"][0].hooks[0](sessionStartPayload);

    expect(onSessionId).toHaveBeenCalledWith("sess_test_123");
    expect(repo.setPhaseSessionId).toHaveBeenCalledWith(phaseId, "sess_test_123");
  });

  it("FileChanged hook → emits run.tool.event (file_changed) + notifies onToolEvent", async () => {
    const onToolEvent = vi.fn();
    const { hooks } = buildHookBridge(makeCfg({ onToolEvent }));

    const fileChangedPayload = {
      session_id: "sess_fc_01",
      hook_event_name: "FileChanged",
      transcript_path: "/tmp/transcript",
      cwd: "/tmp/project",
      file_path: "/tmp/project/src/main.ts",
      change_type: "modified",
    };

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    await hooksRecord["FileChanged"][0].hooks[0](fileChangedPayload);

    const toolEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.tool.event"
    );
    expect(toolEvents).toHaveLength(1);
    expect(onToolEvent).toHaveBeenCalledOnce();
    const toolArg = onToolEvent.mock.calls[0][0] as Record<string, unknown>;
    expect(toolArg["kind"]).toBe("file_changed");
  });

  it("Notification hook → emits run.narration (kind=system)", async () => {
    const { hooks } = buildHookBridge(makeCfg());

    const notificationPayload = {
      session_id: "sess_notif_01",
      hook_event_name: "Notification",
      transcript_path: "/tmp/transcript",
      cwd: "/tmp/project",
      message: "Context compacted. New context: 2048 tokens",
    };

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    await hooksRecord["Notification"][0].hooks[0](notificationPayload);

    const narrations = events.filter(
      (e) =>
        (e as Record<string, unknown>)["type"] === "run.narration" &&
        (e as Record<string, unknown>)["kind"] === "system"
    );
    expect(narrations.length).toBeGreaterThan(0);
    const payload = (narrations[0] as Record<string, unknown>)["payload"] as Record<string, unknown>;
    expect(payload["message"]).toContain("Context compacted");
  });

  it("onElicitation → creates question, emits run.question.opened, awaits answer", async () => {
    const elicResolverMap = new Map<string, (a: string) => void>();
    const resolver: ElicitationResolver = {
      openQuestion: (qid) =>
        new Promise((resolve) => {
          elicResolverMap.set(qid, resolve);
        }),
    };

    const { onElicitation } = buildHookBridge(makeCfg({ elicitationResolver: resolver }));

    const elicitRequest = {
      serverName: "arthai",
      message: "Which approach do you prefer?",
      mode: "form" as const,
    };

    const controller = new AbortController();
    // Start the elicitation in background — don't await yet
    const elicitPromise = onElicitation(elicitRequest, { signal: controller.signal });

    // Yield to microtask queue to allow createQuestion + bus.publish to execute
    await new Promise((r) => setImmediate(r));

    // Question should now be in the bus
    const questions = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.question.opened"
    );
    expect(questions.length).toBeGreaterThan(0);
    const q = questions[0] as Record<string, unknown>;
    expect(q["question"]).toBe("Which approach do you prefer?");

    // Resolve the question
    const questionId = q["questionId"] as string;
    elicResolverMap.get(questionId)?.("Option A");

    const result = await elicitPromise;
    expect(result.action).toBe("accept");
    expect((result as Record<string, unknown>)["content"]).toMatchObject({ answer: "Option A" });

    // Answered event emitted
    const answeredEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.question.answered"
    );
    expect(answeredEvents.length).toBeGreaterThan(0);
  });

  it("onElicitation with no active phase → returns decline", async () => {
    const cfg = makeCfg({ getCurrentPhaseId: () => null });
    const { onElicitation } = buildHookBridge(cfg);

    const result = await onElicitation(
      { serverName: "test", message: "any?" },
      { signal: new AbortController().signal }
    );
    expect(result.action).toBe("decline");
  });

  // ─── T-U-HOOK-unknown: unknown hook event type passthrough ────────────────

  it("T-U-HOOK-unknown: hook-bridge registers only known hooks, unregistered types don't fire", () => {
    const { hooks } = buildHookBridge(makeCfg());
    const hooksRecord = hooks as Record<string, unknown>;

    // ATTACK-7: Elicitation must NOT be registered
    expect(hooksRecord["Elicitation"]).toBeUndefined();

    // Known hooks are registered
    expect(hooksRecord["PreToolUse"]).toBeDefined();
    expect(hooksRecord["PostToolUse"]).toBeDefined();
    expect(hooksRecord["Stop"]).toBeDefined();
    expect(hooksRecord["SessionStart"]).toBeDefined();
    expect(hooksRecord["FileChanged"]).toBeDefined();
    expect(hooksRecord["Notification"]).toBeDefined();

    // Unknown event types (e.g. a future SDK hook) are simply not registered
    // and will not be called — the SDK ignores unregistered hook names.
    // bus.publish with kind='system' is used for Notification, so any
    // unstructured event can be handled by emitting to the bus.
    expect(hooksRecord["FutureUnknownHook"]).toBeUndefined();
  });

  // ─── FIX-A12: sanitizeUtf8 unit test ─────────────────────────────────────

  it("FIX-A12: sanitizeUtf8 strips NUL bytes and replaces lone surrogates", () => {
    expect(sanitizeUtf8("hello\x00world")).toBe("helloworld");
    expect(sanitizeUtf8("normal text")).toBe("normal text");
    // NUL bytes stripped
    expect(sanitizeUtf8("\x00\x00\x00")).toBe("");
    // Lone surrogates replaced with replacement character
    const withSurrogate = "before\uD800after";
    const sanitized = sanitizeUtf8(withSurrogate);
    expect(sanitized).not.toContain("\uD800");
    expect(sanitized).toContain("before");
    expect(sanitized).toContain("after");
  });

  // ─── FIX-A12: Notification handler sanitizes message ────────────────────

  it("FIX-A12: Notification hook sanitizes NUL bytes in message before publishing", async () => {
    const { hooks } = buildHookBridge(makeCfg());

    const notificationWithNul = {
      session_id: "sess_nul_01",
      hook_event_name: "Notification",
      transcript_path: "/tmp/transcript",
      cwd: "/tmp/project",
      message: "Context\x00compacted",
    };

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<void>> }>>;
    await hooksRecord["Notification"][0].hooks[0](notificationWithNul);

    const narrations = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.narration"
    );
    expect(narrations.length).toBeGreaterThan(0);
    const payload = (narrations[0] as Record<string, unknown>)["payload"] as Record<string, unknown>;
    expect(payload["message"]).toBe("Contextcompacted"); // NUL stripped
    expect(String(payload["message"])).not.toContain("\x00");
  });

  // ─── FIX-A16: onElicitation maps schema → choices ────────────────────────

  it("FIX-A16: onElicitation extracts choices from schema.enum", async () => {
    const elicResolverMap = new Map<string, (a: string) => void>();
    const resolver: ElicitationResolver = {
      openQuestion: (qid) =>
        new Promise((resolve) => {
          elicResolverMap.set(qid, resolve);
        }),
    };

    const { onElicitation } = buildHookBridge(makeCfg({ elicitationResolver: resolver }));

    const elicitRequestWithChoices = {
      serverName: "arthai",
      message: "Which testing strategy?",
      mode: "form" as const,
      schema: {
        enum: ["unit", "integration", "e2e"],
      },
    };

    const controller = new AbortController();
    const elicitPromise = onElicitation(elicitRequestWithChoices, { signal: controller.signal });

    await new Promise((r) => setImmediate(r));

    const questions = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.question.opened"
    );
    expect(questions.length).toBeGreaterThan(0);
    const q = questions[0] as Record<string, unknown>;
    // FIX-A16: choices should be extracted from schema.enum
    expect(q["choices"]).toEqual(["unit", "integration", "e2e"]);

    const questionId = q["questionId"] as string;
    elicResolverMap.get(questionId)?.("unit");
    await elicitPromise;
  });

  // ─── FIX-79: AskUserQuestion intercept via PreToolUse ────────────────────

  it("FIX-79: PreToolUse with tool_name=AskUserQuestion → persists questions, emits run.question.opened, calls onAskUserQuestion, returns decision:block", async () => {
    const onAskUserQuestion = vi.fn().mockResolvedValue(undefined);
    const { hooks } = buildHookBridge(makeCfg({ onAskUserQuestion }));

    const askUserQuestionPayload = {
      session_id: "sess_auq_01",
      hook_event_name: "PreToolUse",
      transcript_path: "/tmp/transcript",
      cwd: "/tmp/project",
      tool_name: "AskUserQuestion",
      tool_use_id: "tool_use_auq_01",
      tool_input: {
        questions: [
          {
            question: "Which authentication strategy should we use?",
            header: "Auth",
            options: [
              { label: "JWT", description: "Stateless token-based auth" },
              { label: "Session", description: "Server-side sessions" },
            ],
          },
        ],
      },
    };

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<Record<string, unknown>>> }>>;
    const result = await hooksRecord["PreToolUse"][0].hooks[0](askUserQuestionPayload);

    // Must return decision:block (not { continue: true })
    expect(result["decision"]).toBe("block");
    expect(result["continue"]).toBeUndefined();

    // Question should be persisted in repo
    expect(repo.createQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        runId,
        phaseId,
        question: "Which authentication strategy should we use?",
        choices: ["JWT", "Session"],
      })
    );

    // run.question.opened should be published on bus
    const questionOpenedEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.question.opened"
    );
    expect(questionOpenedEvents.length).toBe(1);
    const questionEvent = questionOpenedEvents[0] as Record<string, unknown>;
    expect(questionEvent["question"]).toBe("Which authentication strategy should we use?");
    expect(questionEvent["choices"]).toEqual(["JWT", "Session"]);
    expect(questionEvent["phaseId"]).toBe(phaseId);

    // onAskUserQuestion callback should have been called
    // Signature: (questionIds: string[], questionEntries: AskUserQuestionEntry[], phaseId: string)
    expect(onAskUserQuestion).toHaveBeenCalledOnce();
    const callArgs = onAskUserQuestion.mock.calls[0] as [string[], unknown[], string];
    // callArgs[0] = questionIds (string[])
    expect(callArgs[0]).toHaveLength(1);
    expect(typeof callArgs[0][0]).toBe("string");
    // callArgs[1] = questionEntries
    expect(callArgs[1]).toHaveLength(1);
    expect((callArgs[1][0] as Record<string, unknown>)["question"]).toBe("Which authentication strategy should we use?");
    // callArgs[2] = phaseId
    expect(callArgs[2]).toBe(phaseId);
  });

  it("FIX-79: AskUserQuestion with multiple questions persists all of them", async () => {
    const onAskUserQuestion = vi.fn().mockResolvedValue(undefined);
    const { hooks } = buildHookBridge(makeCfg({ onAskUserQuestion }));

    const payload = {
      session_id: "sess_auq_multi",
      hook_event_name: "PreToolUse",
      transcript_path: "/tmp/transcript",
      cwd: "/tmp/project",
      tool_name: "AskUserQuestion",
      tool_use_id: "tool_use_multi",
      tool_input: {
        questions: [
          {
            question: "Which database?",
            header: "DB",
            options: [
              { label: "Postgres", description: "Relational" },
              { label: "MongoDB", description: "Document" },
            ],
          },
          {
            question: "Which ORM?",
            header: "ORM",
            options: [
              { label: "Drizzle", description: "Lightweight" },
              { label: "Prisma", description: "Full-featured" },
            ],
          },
        ],
      },
    };

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<Record<string, unknown>>> }>>;
    const result = await hooksRecord["PreToolUse"][0].hooks[0](payload);

    expect(result["decision"]).toBe("block");
    // Two createQuestion calls
    expect(repo.createQuestion).toHaveBeenCalledTimes(2);
    // Two run.question.opened events
    const questionEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.question.opened"
    );
    expect(questionEvents).toHaveLength(2);
    // onAskUserQuestion called once with both questions
    // Signature: (questionIds: string[], questionEntries: AskUserQuestionEntry[], phaseId: string)
    expect(onAskUserQuestion).toHaveBeenCalledOnce();
    const callArgs2 = onAskUserQuestion.mock.calls[0] as [string[], Array<Record<string, unknown>>, string];
    expect(callArgs2[0]).toHaveLength(2); // two question IDs
    const entries = callArgs2[1];
    expect(entries).toHaveLength(2);
    expect(entries[0]["question"]).toBe("Which database?");
    expect(entries[1]["question"]).toBe("Which ORM?");
  });

  it("FIX-79: AskUserQuestion with no active phase → still returns decision:block and skips persist", async () => {
    const onAskUserQuestion = vi.fn().mockResolvedValue(undefined);
    const cfg = makeCfg({ getCurrentPhaseId: () => null, onAskUserQuestion });
    const { hooks } = buildHookBridge(cfg);

    const payload = {
      session_id: "sess_auq_nophase",
      hook_event_name: "PreToolUse",
      transcript_path: "/tmp/transcript",
      cwd: "/tmp/project",
      tool_name: "AskUserQuestion",
      tool_use_id: "tool_nophase",
      tool_input: {
        questions: [
          {
            question: "Pick one?",
            header: "Choice",
            options: [{ label: "A", description: "Option A" }, { label: "B", description: "Option B" }],
          },
        ],
      },
    };

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<Record<string, unknown>>> }>>;
    const result = await hooksRecord["PreToolUse"][0].hooks[0](payload);

    // Still block even when no phase — prevents SDK from proceeding headlessly
    expect(result["decision"]).toBe("block");
    // No question persisted (phaseId required for FK)
    expect(repo.createQuestion).not.toHaveBeenCalled();
    // onAskUserQuestion not called (no phaseId)
    expect(onAskUserQuestion).not.toHaveBeenCalled();
  });

  it("FIX-79: normal PreToolUse (not AskUserQuestion) still emits run.tool.event and returns continue:true", async () => {
    const { hooks } = buildHookBridge(makeCfg());
    const preHook = rawHooks.find((h) => h.hook_event_name === "PreToolUse");
    expect(preHook).toBeDefined();

    const hooksRecord = hooks as Record<string, Array<{ hooks: Array<(input: unknown) => Promise<Record<string, unknown>>> }>>;
    const result = await hooksRecord["PreToolUse"][0].hooks[0](preHook!.payload);

    expect(result["continue"]).toBe(true);
    expect(result["decision"]).toBeUndefined();

    const toolEvents = events.filter(
      (e) => (e as Record<string, unknown>)["type"] === "run.tool.event"
    );
    expect(toolEvents).toHaveLength(1);
  });
});
