/**
 * Hook bridge — translates SDK hook payloads → typed RunEvents on the bus.
 *
 * AD-3 contract:
 *   - onElicitation → run.question.opened (NOT a hook) — fires for MCP elicitations only
 *   - hooks.PreToolUse → run.tool.event (kind='pre')
 *     SPECIAL: if tool_name === "AskUserQuestion" → intercept, persist questions,
 *     publish run.question.opened, call onAskUserQuestion callback, return decision:block.
 *     AskUserQuestion is a Claude Code SDK builtin — NOT routed through onElicitation.
 *   - hooks.PostToolUse → run.tool.event (kind='post') + narrator trigger
 *   - hooks.Stop → phase-end signal (NOT run.terminal — runner decides)
 *   - hooks.SessionStart → capture session_id for run_phases linkage
 *   - hooks.FileChanged → run.tool.event (kind='file_changed')
 *   - hooks.Notification → run.narration (kind='system')
 *
 * NEVER register both onElicitation AND hooks.Elicitation (ATTACK-7 dual-fire).
 *
 * Phase 0 finding: PostToolUse.tool_response is a JSON object, NOT a string.
 *
 * This is a pure factory — no state machine. State machine lives in runner.ts.
 */

import { nanoid } from "nanoid";
import type { RunEventBus } from "../api/run-sse-bus.js";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type {
  PreToolUseHookInput,
  PostToolUseHookInput,
  StopHookInput,
  SessionStartHookInput,
  FileChangedHookInput,
  NotificationHookInput,
  HookInput,
  ElicitationRequest,
  ElicitationResult,
  HookJSONOutput,
} from "@anthropic-ai/claude-agent-sdk";
import type { RunsRepo } from "./repo.js";

// ─── Control queue interface ──────────────────────────────────────────────────
// Minimal interface used by hook-bridge to resolve elicitation promises.
// Full implementation in control.ts.

export interface ElicitationResolver {
  /** Open a new question, returning a promise resolved when user answers.
   * FIX-A7: optional signal — if provided, aborts the waiting promise when triggered. */
  openQuestion(questionId: string, signal?: AbortSignal): Promise<string>;
}

// ─── Tool event types ─────────────────────────────────────────────────────────

export interface ToolEvent {
  toolName: string;
  kind: "pre_tool_use" | "post_tool_use" | "file_changed";
  toolInput?: unknown;
  toolResponse?: unknown;
  durationMs?: number;
  sessionId?: string;
}

// ─── SessionId capture ────────────────────────────────────────────────────────

/** Called by runner when SessionStart fires; runner uses it to set run_phases.session_id */
export type SessionIdCallback = (sessionId: string) => void;

/** Called when Stop hook fires — runner decides if this means phase-end. */
export type StopCallback = () => void;

/** Called when PostToolUse fires — narrator uses this for throttled narration. */
export type ToolEventCallback = (event: ToolEvent) => void;

// ─── AskUserQuestion intercept ────────────────────────────────────────────────

/** One question entry from the AskUserQuestion tool input. */
export interface AskUserQuestionEntry {
  question: string;
  header: string;
  choices: string[];
}

/**
 * Called by hook-bridge when the SDK fires AskUserQuestion (builtin tool).
 * The runner uses this to set its internal state and register resumption resolvers.
 *
 * @param questionIds - IDs of the newly created question rows (so runner can track them)
 * @param questionEntries - parsed question data for augmenting the re-spawn prompt
 * @param phaseId - current phase ID
 */
export type AskUserQuestionCallback = (
  questionIds: string[],
  questionEntries: AskUserQuestionEntry[],
  phaseId: string
) => Promise<void>;

// ─── Bridge config ────────────────────────────────────────────────────────────

export interface HookBridgeConfig {
  runId: string;
  /** Current phase ID — updated by runner as phases advance */
  getCurrentPhaseId: () => string | null;
  bus: RunEventBus;
  repo: RunsRepo;
  /** Resolves elicitation promises when user answers via API */
  elicitationResolver: ElicitationResolver;
  /** Notified when SessionStart fires */
  onSessionId?: SessionIdCallback;
  /** Notified when Stop fires (phase boundary detection) */
  onStop?: StopCallback;
  /** Notified on every PostToolUse/FileChanged (narrator trigger, AD-6) */
  onToolEvent?: ToolEventCallback;
  /**
   * Called when PreToolUse intercepts AskUserQuestion.
   * The hook-bridge will have already persisted + published the questions before
   * calling this callback, so the runner only needs to set its internal state.
   * After this returns, the hook returns decision:block to halt the SDK.
   */
  onAskUserQuestion?: AskUserQuestionCallback;
}

// ─── Bridge factory ───────────────────────────────────────────────────────────

export interface HookBridgeResult {
  /** Wire into Options.hooks */
  hooks: Options["hooks"];
  /** Wire into Options.onElicitation — NEVER wire Elicitation hook too (ATTACK-7) */
  onElicitation: NonNullable<Options["onElicitation"]>;
}

// ─── Sanitization helpers (FIX-A12) ──────────────────────────────────────────

/**
 * Strip NUL bytes (\x00) from a string. Non-UTF-8 sequences are replaced with
 * U+FFFD (replacement character). Prevents DB errors on malformed input.
 */
export function sanitizeUtf8(s: string): string {
  // Strip NUL bytes
  let result = s.replace(/\x00/g, "");
  // Replace lone surrogates that can't be encoded in UTF-8
  result = result.replace(/[\uD800-\uDFFF]/g, "�");
  return result;
}

/**
 * FIX-A16: Extract choices from an ElicitationRequest schema, if present.
 * The SDK's ElicitationRequest may include a schema with enum-like choices.
 */
function extractChoices(request: ElicitationRequest): string[] | null {
  // Type-safely inspect the schema field (SDK type may not expose it fully)
  const schema = (request as unknown as Record<string, unknown>)["schema"];
  if (!schema || typeof schema !== "object") return null;
  const schemaObj = schema as Record<string, unknown>;
  // Look for a properties field with an enum
  if (Array.isArray(schemaObj["enum"])) {
    return (schemaObj["enum"] as unknown[]).map(String);
  }
  // Look for oneOf / anyOf with const values (choice-style schema)
  if (Array.isArray(schemaObj["oneOf"])) {
    return (schemaObj["oneOf"] as unknown[])
      .map((o) => (typeof o === "object" && o !== null ? (o as Record<string, unknown>)["const"] : null))
      .filter((v): v is string => typeof v === "string");
  }
  return null;
}

// ─── Unknown hook event passthrough (FIX-A10 / T-U-HOOK-unknown) ─────────────

// The hooks object is typed — unknown events can't fire through it.
// The bus passthrough for unregistered events is handled at build time:
// any hook event not in our registered list is not called at all.
// We document this here so T-U-HOOK-unknown can assert bus behaviour.

// ─── Bridge factory ───────────────────────────────────────────────────────────

/**
 * Build the SDK hooks + onElicitation callbacks for a run session.
 *
 * Returns pure callback config — no state machine inside.
 * Runner owns lifecycle; hook-bridge is the SDK → bus translator.
 */
export function buildHookBridge(cfg: HookBridgeConfig): HookBridgeResult {
  const { runId, getCurrentPhaseId, bus, repo, elicitationResolver, onSessionId, onStop, onToolEvent, onAskUserQuestion } = cfg;

  // ─── Elicitation (AskUserQuestion via MCP protocol) ────────────────────────
  // Per AD-3: onElicitation, NOT hooks.Elicitation (ATTACK-7)

  const onElicitation = async (
    request: ElicitationRequest,
    options: { signal: AbortSignal }
  ): Promise<ElicitationResult> => {
    const phaseId = getCurrentPhaseId();
    if (!phaseId) {
      // No active phase — decline safely
      return { action: "decline" };
    }

    const questionId = `rqn_${nanoid()}`;
    const question = sanitizeUtf8(request.message ?? "Input required");
    const now = new Date();

    // FIX-A16: map request.schema → choices if it contains enum-style choices
    const choices = extractChoices(request);

    // Persist question row
    await repo.createQuestion({
      id: questionId,
      runId,
      phaseId,
      question,
      choices,
      defaultChoice: null,
      askedAt: now,
      expiresAt: null,
    });

    // Emit on bus — UI auto-scrolls to question (DS-3)
    bus.publish({
      type: "run.question.opened",
      runId,
      questionId,
      phaseId,
      question,
      choices,
      defaultChoice: null,
      expiresAt: null,
    });

    // FIX-A7: forward options.signal to the resolver so cancel can abort the wait
    let answer: string;
    try {
      answer = await elicitationResolver.openQuestion(questionId, options.signal);
    } catch {
      // Resolver failed or was cancelled — decline
      return { action: "decline" };
    }

    // Emit answered event
    bus.publish({
      type: "run.question.answered",
      runId,
      questionId,
      phaseId,
      answer,
    });

    // Return answer content to SDK
    return { action: "accept", content: { answer } };
  };

  // ─── Hook callbacks ────────────────────────────────────────────────────────

  const preToolUseCallback = async (input: HookInput): Promise<HookJSONOutput> => {
    const payload = input as PreToolUseHookInput;
    const phaseId = getCurrentPhaseId();
    const toolName = payload.tool_name ?? "unknown";

    // ── AskUserQuestion intercept (FIX #79) ──────────────────────────────────
    // AskUserQuestion is a Claude Code SDK builtin — NOT routed through onElicitation.
    // We intercept it here, persist + publish each question, then block the tool
    // so the SDK halts and the runner can hold the phase in awaiting_user.
    // Always return decision:block even when phaseId is null — prevents headless default.
    if (toolName === "AskUserQuestion") {
      const toolInput = payload.tool_input as Record<string, unknown> | null | undefined;
      const rawQuestions = Array.isArray(toolInput?.["questions"]) ? toolInput["questions"] : [];

      // When there is no active phase, we can't persist questions (phaseId FK required).
      // Still block the tool to prevent headless fallthrough.
      if (!phaseId) {
        return { decision: "block", reason: "No active phase — AskUserQuestion blocked" };
      }

      // Parse and persist each question
      const questionEntries: AskUserQuestionEntry[] = [];
      const questionIds: string[] = [];
      for (const q of rawQuestions) {
        const qObj = q as Record<string, unknown>;
        const question = sanitizeUtf8(String(qObj["question"] ?? "Input required"));
        const header = sanitizeUtf8(String(qObj["header"] ?? ""));
        const rawOptions = Array.isArray(qObj["options"]) ? qObj["options"] : [];
        const choices = (rawOptions as Array<Record<string, unknown>>).map((o) =>
          sanitizeUtf8(String(o["label"] ?? ""))
        ).filter(Boolean);

        const questionId = `rqn_${nanoid()}`;
        const now = new Date();

        await repo.createQuestion({
          id: questionId,
          runId,
          phaseId,
          question,
          choices: choices.length > 0 ? choices : null,
          defaultChoice: null,
          askedAt: now,
          expiresAt: null,
        });

        bus.publish({
          type: "run.question.opened",
          runId,
          questionId,
          phaseId,
          question,
          choices: choices.length > 0 ? choices : null,
          defaultChoice: null,
          expiresAt: null,
        });

        questionEntries.push({ question, header, choices });
        questionIds.push(questionId);
      }

      // Notify runner so it can set phaseAwaitingUserInput flag.
      // Pass questionIds so runner doesn't need to re-fetch from DB.
      if (onAskUserQuestion) {
        await onAskUserQuestion(questionIds, questionEntries, phaseId);
      }

      // Block the tool — SDK sees decision:block, halts, iterator ends
      return { decision: "block", reason: "Awaiting user answer in Orchestrate UI" };
    }

    bus.publish({
      type: "run.tool.event",
      runId,
      phaseId,
      subtype: "pre_tool_use",
      toolName,
      hookPayload: payload as unknown as Record<string, unknown>,
    });
    return { continue: true };
  };

  const postToolUseCallback = async (input: HookInput): Promise<HookJSONOutput> => {
    const payload = input as PostToolUseHookInput;
    const phaseId = getCurrentPhaseId();
    const toolName = payload.tool_name ?? "unknown";

    // Phase 0 finding: tool_response is a JSON object, NOT a string
    const toolResponse = payload.tool_response as unknown;

    bus.publish({
      type: "run.tool.event",
      runId,
      phaseId,
      subtype: "post_tool_use",
      toolName,
      hookPayload: {
        ...payload as unknown as Record<string, unknown>,
        // Ensure tool_response is serializable
        tool_response: typeof toolResponse === "object" ? toolResponse : String(toolResponse),
      },
    });

    // Notify narrator (AD-6: PostToolUse triggers narrator throttle eval)
    if (onToolEvent) {
      onToolEvent({
        toolName,
        kind: "post_tool_use",
        toolInput: payload.tool_input,
        toolResponse,
        durationMs: (payload as unknown as { duration_ms?: number }).duration_ms,
        sessionId: payload.session_id,
      });
    }
    return { continue: true };
  };

  const stopCallback = async (input: HookInput): Promise<HookJSONOutput> => {
    const payload = input as StopHookInput;
    // Emit session context as system narration
    const phaseId = getCurrentPhaseId();
    if (payload.last_assistant_message) {
      bus.publish({
        type: "run.narration",
        runId,
        phaseId,
        kind: "system",
        payload: {
          message: `Phase session ended. Last message: ${String(payload.last_assistant_message).slice(0, 200)}`,
          hook: "Stop",
        },
        narrationSeq: 0, // repo will assign actual seq
      });
    }
    // #80 fix: Stop fires reliably at natural phase completion (Phase 0 confirmed).
    // SessionStart fires only on long sessions — Stop is the reliable capture path.
    // session_id is present on BaseHookInput and available here.
    if (payload.session_id && onSessionId) {
      onSessionId(payload.session_id);
    }
    // Notify runner — it decides if this means phase-end
    onStop?.();
    return { continue: true };
  };

  const sessionStartCallback = async (input: HookInput): Promise<HookJSONOutput> => {
    const payload = input as SessionStartHookInput;
    if (payload.session_id && onSessionId) {
      onSessionId(payload.session_id);
    }
    return { continue: true };
  };

  const fileChangedCallback = async (input: HookInput): Promise<HookJSONOutput> => {
    const payload = input as FileChangedHookInput;
    const phaseId = getCurrentPhaseId();
    const toolName = "FileChanged";

    bus.publish({
      type: "run.tool.event",
      runId,
      phaseId,
      subtype: "post_tool_use",
      toolName,
      hookPayload: payload as unknown as Record<string, unknown>,
    });

    if (onToolEvent) {
      onToolEvent({
        toolName,
        kind: "file_changed",
        toolInput: { filePath: (payload as unknown as { file_path?: string }).file_path },
        sessionId: payload.session_id,
      });
    }
    return { continue: true };
  };

  const notificationCallback = async (input: HookInput): Promise<HookJSONOutput> => {
    const payload = input as NotificationHookInput;
    const phaseId = getCurrentPhaseId();
    const rawMsg = (payload as unknown as { message?: string }).message ?? JSON.stringify(payload);
    // FIX-A12: sanitize notification message before publishing
    const message = sanitizeUtf8(rawMsg);

    bus.publish({
      type: "run.narration",
      runId,
      phaseId,
      kind: "system",
      payload: {
        message,
        hook: "Notification",
        raw: payload as unknown as Record<string, unknown>,
      },
      narrationSeq: 0,
    });
    return { continue: true };
  };

  // ─── Wire hooks ────────────────────────────────────────────────────────────
  // Per AD-3: NEVER register hooks.Elicitation — only onElicitation callback.

  const hooks: Options["hooks"] = {
    PreToolUse: [{ hooks: [preToolUseCallback] }],
    PostToolUse: [{ hooks: [postToolUseCallback] }],
    Stop: [{ hooks: [stopCallback] }],
    SessionStart: [{ hooks: [sessionStartCallback] }],
    FileChanged: [{ hooks: [fileChangedCallback] }],
    Notification: [{ hooks: [notificationCallback] }],
    // Elicitation hook intentionally NOT registered (AD-3 / ATTACK-7)
  };

  return { hooks, onElicitation };
}
