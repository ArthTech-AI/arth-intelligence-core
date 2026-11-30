import { nanoid } from "nanoid";
import { buildHookBridge } from "../hook-bridge.js";
import { runSdkSession, RunAborted } from "../sdk-adapter.js";
import { OrchestrateOtelBridge } from "../orchestrate-otel-bridge.js";
import { createSession, stampSessionRunId } from "../../state/store.js";
import type { PhaseReport } from "../../api/run-sse-bus.js";
import type { ElicitationResolver, AskUserQuestionEntry } from "../hook-bridge.js";
import {
  summarizeToolInput,
  makePhaseStats,
  extractPrUrl,
  extractPlanSummary,
  extractTestCount,
  extractTestFailures,
  extractCommitCount,
  extractBranch,
} from "../phase-stats.js";
import { PHASE_PERMISSION_MODE, GATE_PHASES, PHASE_CHAIN } from "./constants.js";
import { checkSkipDependencies } from "./gate-helpers.js";
import { ShipGateNotConfirmed, SkipDependencyError } from "./errors.js";
import type { ExecutePhaseOptions, AnsweredQuestion, RunnerContext, RunnerDeps } from "./types.js";

// ─── Local helper ─────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Phase execution ──────────────────────────────────────────────────────────

export async function executePhase(
  opts: ExecutePhaseOptions,
  ctx: RunnerContext,
  deps: RunnerDeps,
  helpers: {
    awaitGateFn: (ctx: RunnerContext, runId: string, phaseId: string, gateType: "plan_approval" | "ship_confirmation") => Promise<boolean>;
  }
): Promise<{
  status: "completed" | "failed" | "cancelled" | "gate_rejected" | "awaiting_user";
  reason?: string;
  /** Set when status === "awaiting_user" — answers to prepend on re-spawn. */
  answeredQuestions?: AnsweredQuestion[];
  /** Set when status === "awaiting_user" — phaseId that needs re-spawn. */
  awaitingPhaseId?: string;
}> {
  const {
    runId,
    projectId,
    phaseName,
    phaseIdx,
    goal,
    cwd,
    bundles,
    flags,
    abortController,
    autoApprovePlan,
  } = opts;
  const phaseId = `rph_${nanoid()}`;
  const permissionMode = PHASE_PERMISSION_MODE[phaseName];
  const phaseStartedAt = new Date();

  // FIX-A5 / EC-12: check skip BEFORE creating phase row or starting SDK
  if (deps.control.isSkipped(runId, phaseId)) {
    const missingDeps = checkSkipDependencies(phaseName);
    const ackedDeps = deps.control.getAckedDependencies(runId, phaseId);
    const unhandled = missingDeps.filter((d) => !ackedDeps.includes(d));
    if (unhandled.length > 0) {
      throw new SkipDependencyError(phaseName, unhandled);
    }
    await deps.repo.createPhase({
      id: phaseId,
      runId,
      phase: phaseName,
      phaseIdx,
      status: "skipped",
      flags,
    });
    await deps.repo.updatePhaseStatus(phaseId, "skipped", {
      endedAt: new Date(),
    });
    deps.bus.publish({
      type: "run.phase.started",
      runId,
      phaseId,
      phase: phaseName,
      phaseIdx,
    });
    deps.bus.publish({
      type: "run.phase.ended",
      runId,
      phaseId,
      phase: phaseName,
      phaseIdx,
      status: "skipped",
      durationMs: 0,
      costUsd: 0,
    });
    return { status: "completed" };
  }

  // Create phase row
  await deps.repo.createPhase({
    id: phaseId,
    runId,
    phase: phaseName,
    phaseIdx,
    status: "running",
    flags,
  });

  // EC-1: track active phase for process-level crash recovery
  ctx.activePhaseByRun.set(runId, phaseId);

  // Update run's current_phase_id
  await deps.repo.updateRunStatus(runId, "running", {
    currentPhaseId: phaseId,
  });

  // Emit phase started
  deps.bus.publish({
    type: "run.phase.started",
    runId,
    phaseId,
    phase: phaseName,
    phaseIdx,
  });

  // Initialize narrator for this phase
  deps.narrator.initPhase(phaseId, runId, goal, phaseName);

  // FIX-A1 / M5: ship phase uses a PRE-phase gate (ship_confirmation fires before SDK starts).
  // Plan phases use a POST-phase gate (plan_approval fires after SDK completes).
  // For ship: await gate → set ship_gate_confirmed=true in DB → start SDK.
  if (phaseName === "ship" && !autoApprovePlan) {
    // Present the ship gate to the user BEFORE running the SDK
    await deps.repo.updateRunStatus(runId, "awaiting_gate");
    await deps.repo.updatePhaseStatus(phaseId, "awaiting_gate", {
      gateType: "ship_confirmation",
      gateState: "requested",
    });

    deps.bus.publish({
      type: "run.gate.requested",
      runId,
      phaseId,
      gateType: "ship_confirmation",
    });

    // Await user confirmation — resolveGate will set ship_gate_confirmed=true in DB
    const approved = await helpers.awaitGateFn(ctx, runId, phaseId, "ship_confirmation");
    if (!approved) {
      deps.narrator.clearPhase(phaseId);
      await deps.repo.updatePhaseStatus(phaseId, "failed", {
        endedAt: new Date(),
        gateState: "rejected",
      });
      deps.bus.publish({
        type: "run.phase.ended",
        runId,
        phaseId,
        phase: phaseName,
        phaseIdx,
        status: "failed",
        durationMs: Date.now() - phaseStartedAt.getTime(),
        costUsd: 0,
      });
      return { status: "gate_rejected", reason: "ship_confirmation rejected" };
    }

    // Gate approved — update phase back to running
    await deps.repo.updateRunStatus(runId, "running", { currentPhaseId: phaseId });
    await deps.repo.updatePhaseStatus(phaseId, "running");
  }

  // FIX-A1: double-check ship_gate_confirmed in DB as safety net
  if (phaseName === "ship" && !autoApprovePlan) {
    const runRow = await deps.repo.getRun(runId);
    if (!runRow || !runRow.shipGateConfirmed) {
      throw new ShipGateNotConfirmed(runId);
    }
  }

  // Build elicitation resolver for this run
  const elicitationResolver: ElicitationResolver = {
    openQuestion: (questionId: string, signal?: AbortSignal): Promise<string> => {
      return new Promise<string>((resolve, reject) => {
        const resolvers = ctx.elicitationResolvers.get(runId);
        if (!resolvers) {
          reject(new Error("Run not active"));
          return;
        }
        resolvers.set(questionId, resolve);
        // Update run status to awaiting_user
        void deps.repo.updateRunStatus(runId, "awaiting_user");

        // FIX-A7: if the elicitation signal aborts, reject and mark cancelled
        if (signal) {
          signal.addEventListener("abort", () => {
            resolvers.delete(questionId);
            reject(new Error("Elicitation aborted by signal"));
          }, { once: true });
        }
      });
    },
  };

  // #91: Phase-level stats — accumulated during SDK iterator, used for phase report
  const phaseStats = makePhaseStats();

  // Build hook bridge
  let currentPhaseId: string | null = phaseId;
  let capturedSessionId: string | null = null;
  let phaseStopReceived = false;
  // FIX-79: set when AskUserQuestion intercept fires; prevents treating SDK-end as completion
  let phaseAwaitingUserInput = false;
  // FIX-79: accumulate question entries from AskUserQuestion tool input for batch tracking
  const askUserQuestionBatchIds: string[] = [];
  const askUserQuestionTexts = new Map<string, string>();

  const { hooks, onElicitation } = buildHookBridge({
    runId,
    getCurrentPhaseId: () => currentPhaseId,
    bus: deps.bus,
    repo: deps.repo,
    elicitationResolver,
    onSessionId: (sessionId) => {
      capturedSessionId = sessionId;
      void deps.repo.setPhaseSessionId(phaseId, sessionId);
      // #97: every phase fires a fresh SDK session_id. Each one needs its
      // own sessions_v1 row so run_phases.session_id resolves cleanly and
      // the run-detail page can deep-link per phase. createSession is
      // idempotent (ON CONFLICT DO NOTHING) so the bridge's flush at run
      // end stays safe.
      if (deps.db) {
        const db = deps.db;
        const nowIso = new Date().toISOString();
        void (async () => {
          try {
            await createSession(db, {
              id: sessionId,
              projectId,
              tool: "claude-code",
              status: "active",
              startedAt: nowIso,
            });
            await stampSessionRunId(db, sessionId, runId);
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error(`[orchestrate] failed to stamp sessions_v1 row for ${sessionId}:`, err);
          }
        })();
      }
      // #97: lazy-create the OTel bridge on first session_id observation.
      // The in-process SDK doesn't export OTel over OTLP, so this bridge is
      // the ONLY path that lands orchestrate runs in sessions_v1 / spans /
      // traces / session_segments. We default ON whenever the runner has a
      // db reference. Set ARTH_ORCHESTRATE_OTEL_BRIDGE=0 to disable
      // (e.g., to debug without DB writes).
      const bridgeFlag = (process.env["ARTH_ORCHESTRATE_OTEL_BRIDGE"] ?? "").toLowerCase().trim();
      const bridgeDisabled = bridgeFlag === "0" || bridgeFlag === "false" || bridgeFlag === "no" || bridgeFlag === "off";
      if (
        !bridgeDisabled &&
        deps.db &&
        !ctx.otelBridges.has(runId)
      ) {
        const bridge = new OrchestrateOtelBridge({
          sdkSessionId: sessionId,
          runId,
          projectId,
          goal,
        });
        bridge.onPhaseStart(phaseName);
        ctx.otelBridges.set(runId, bridge);
      } else {
        // Bridge already exists from a prior phase — start the new phase span.
        const bridge = ctx.otelBridges.get(runId);
        if (bridge) bridge.onPhaseStart(phaseName);
      }
    },
    onStop: () => {
      phaseStopReceived = true;
    },
    onToolEvent: (event) => {
      deps.narrator.onToolEvent(runId, phaseId, event);
    },
    // FIX-79: intercept AskUserQuestion — hook-bridge already persisted + published
    // the questions and passes their IDs directly so we don't need to re-fetch.
    onAskUserQuestion: async (questionIds: string[], questionEntries: AskUserQuestionEntry[], _phaseId: string) => {
      phaseAwaitingUserInput = true;
      for (let i = 0; i < questionIds.length; i++) {
        const qId = questionIds[i];
        const entry = questionEntries[i];
        if (qId && entry && !askUserQuestionBatchIds.includes(qId)) {
          askUserQuestionBatchIds.push(qId);
          askUserQuestionTexts.set(qId, entry.question);
        }
      }
    },
  });

  // Build prompt
  const flagStr = flags.length > 0 ? " " + flags.join(" ") : "";
  const phaseCommand = phaseName === "review_pr" ? "review-pr" : phaseName;
  const prompt = `/${phaseCommand} ${goal}${flagStr}`;

  let outputBytes = 0;
  let lastPersistedBytes = 0;
  let truncationEmitted = false;
  // #85: accumulate phase cost from SDK result message
  let phaseCostUsd = 0;

  // FIX-A4 / EC-H: ship phase gate lock — lock around the entire SDK session
  if (phaseName === "ship") {
    await deps.repo.setShipGateLocked(runId, true);
  }

  // Suppress unused variable warning for capturedSessionId (used in onSessionId callback)
  void capturedSessionId;
  // Suppress unused variable warning for phaseStopReceived (set in onStop callback)
  void phaseStopReceived;

  try {
    // Iterate SDK session
    for await (const msg of runSdkSession({
      prompt,
      cwd,
      permissionMode,
      runId,
      bundles,
      requiredSkills: [phaseCommand],
      hooks,
      onElicitation,
      abortSignal: abortController.signal,
    })) {
      // Check for truncation notice — EC-B Phase 5: emit user-visible system narration
      const msgAny = msg as unknown as Record<string, unknown>;
      if (msgAny["_truncationNotice"]) {
        // Emit system narration so user sees why output stopped
        const noticeRow = await deps.repo.appendNarration({
          runId,
          phaseId,
          kind: "system",
          payload: { message: "Output truncated at 50MB cap" },
        });
        deps.bus.publish({
          type: "run.narration",
          runId,
          phaseId,
          kind: "system",
          payload: { message: "Output truncated at 50MB cap" },
          narrationSeq: Number(noticeRow.seq ?? 0),
        });
        continue;
      }

      // Check for truncation marker — sdk-adapter already aborted after emitting this
      if (msgAny["_truncationMarker"]) {
        if (!truncationEmitted) {
          truncationEmitted = true;
          const droppedBytes = (msgAny["_droppedBytes"] as number) ?? 0;
          const droppedAfter = (msgAny["_outputBytes"] as number) ?? 0;
          // FIX-A15: persist first, then publish with real seq
          const narRow = await deps.repo.appendNarration({
            runId,
            phaseId,
            kind: "error",
            payload: {
              message: "Phase exceeded 50MB output cap",
              dropped_after: droppedAfter,
              dropped_bytes: droppedBytes,
            },
          });
          deps.bus.publish({
            type: "run.narration",
            runId,
            phaseId,
            kind: "error",
            payload: {
              message: "Phase exceeded 50MB output cap",
              dropped_after: droppedAfter,
              dropped_bytes: droppedBytes,
            },
            narrationSeq: Number(narRow.seq ?? 0),
          });
          // FIX-A3: advance to phase failure with explicit reason
          currentPhaseId = null;
          deps.narrator.clearPhase(phaseId);
          await deps.repo.updatePhaseStatus(phaseId, "failed", {
            endedAt: new Date(),
          });
          deps.bus.publish({
            type: "run.phase.ended",
            runId,
            phaseId,
            phase: phaseName,
            phaseIdx,
            status: "failed",
            durationMs: Date.now() - phaseStartedAt.getTime(),
            costUsd: 0,
          });
          return { status: "failed", reason: "output_cap_exceeded" };
        }
        continue;
      }

      // #85: Capture cost from SDK result message (type='result').
      // The SDK emits total_cost_usd on both success and error subtypes.
      if (msg.type === "result") {
        const totalCostUsd = (msgAny["total_cost_usd"] as number | undefined) ?? 0;
        if (typeof totalCostUsd === "number" && totalCostUsd > 0) {
          phaseCostUsd = totalCostUsd;
        }
      }

      // Track output bytes
      outputBytes = (msgAny["_outputBytes"] as number) ?? outputBytes;

      // FIX-A11: atomic increment, track last persisted to avoid over-counting
      if (outputBytes - lastPersistedBytes >= 1024 * 1024) {
        const delta = outputBytes - lastPersistedBytes;
        lastPersistedBytes = outputBytes;
        void deps.repo.incrementPhaseOutputBytes(phaseId, delta);
      }

      // #91: Process assistant messages — emit live story events
      if (msg.type === "assistant") {
        const m = (msg as unknown as {
          message?: {
            content?: Array<Record<string, unknown>>;
            model?: string;
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
          };
          parent_tool_use_id?: string | null;
        }).message;
        // #97: capture model + token usage on the bridge's trace aggregate
        {
          const bridge = ctx.otelBridges.get(runId);
          if (bridge && m) {
            bridge.onAssistantUsage({
              model: m.model ?? null,
              inputTokens: m.usage?.input_tokens ?? null,
              outputTokens: m.usage?.output_tokens ?? null,
              cacheReadTokens: m.usage?.cache_read_input_tokens ?? null,
              cacheWriteTokens: m.usage?.cache_creation_input_tokens ?? null,
            });
          }
        }
        // pull parent_tool_use_id off the SDK envelope (one level up from .message)
        const parentToolUseId = (msg as unknown as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null;
        for (const block of (m?.content ?? [])) {
          if (block["type"] === "text") {
            const text = (block["text"] as string | undefined) ?? "";
            if (text) {
              // Accumulate for per-phase report extractors
              phaseStats.assistantTexts.push(text);
              deps.bus.publish({
                type: "run.assistant.text",
                runId,
                phaseId,
                text,
              });
            }
          } else if (block["type"] === "tool_use") {
            const toolName = (block["name"] as string | undefined) ?? "Unknown";
            const toolUseId = (block["id"] as string | undefined) ?? nanoid();
            const toolInput = (block["input"] as Record<string, unknown> | undefined) ?? {};
            const inputSummary = summarizeToolInput(toolName, toolInput);
            const isReadOnly = toolName === "Read" || toolName === "Glob";
            const groupKey = isReadOnly ? `read-burst-${phaseId}` : null;

            deps.bus.publish({
              type: "run.assistant.tool_use",
              runId,
              phaseId,
              toolUseId,
              toolName,
              inputSummary,
              groupKey,
            });
            // #97: feed the OTel bridge so this tool call appears in the synthesized DAG.
            {
              const bridge = ctx.otelBridges.get(runId);
              if (bridge) {
                bridge.onToolUse({ toolUseId, toolName, inputSummary, parentToolUseId });
              }
            }

            // Accumulate phase stats
            if (toolName === "Read" || toolName === "Glob") {
              phaseStats.filesReadCount++;
            } else if (toolName === "Write" || toolName === "Edit" || toolName === "NotebookEdit") {
              const fp = (toolInput["file_path"] as string | undefined) ?? "";
              if (fp) phaseStats.filesWritten.add(fp);
            } else if (toolName === "Bash") {
              phaseStats.bashCount++;
            }

            // Task tool → also emit run.agent.spawned
            if (toolName === "Task") {
              const subagentType = (toolInput["subagent_type"] as string | undefined) ?? "general-purpose";
              const taskDescription = ((toolInput["description"] as string | undefined) ?? "").slice(0, 120);
              phaseStats.agentsSpawned.push({ subagentType, description: taskDescription });
              deps.bus.publish({
                type: "run.agent.spawned",
                runId,
                phaseId,
                toolUseId,
                subagentType,
                taskDescription,
              });
            }
          }
        }
      }

      // #91: Process user messages — tool_result blocks
      if (msg.type === "user") {
        const m = (msg as unknown as { message?: { content?: unknown } }).message;
        if (Array.isArray(m?.content)) {
          for (const block of (m!.content as Array<Record<string, unknown>>)) {
            if (block["type"] === "tool_result") {
              const toolUseId = (block["tool_use_id"] as string | undefined) ?? "";
              const isError = (block["is_error"] as boolean | undefined) ?? false;
              const rawContent = block["content"];
              let resultText = "";
              if (typeof rawContent === "string") {
                resultText = rawContent;
              } else if (Array.isArray(rawContent)) {
                // content array with text blocks
                for (const c of rawContent as Array<Record<string, unknown>>) {
                  if (c["type"] === "text") resultText += (c["text"] as string) ?? "";
                }
              } else if (rawContent != null) {
                resultText = JSON.stringify(rawContent);
              }
              const resultPreview = resultText ? resultText.slice(0, 200) : null;

              // Capture last Bash results for phase report extractors
              if (resultText) phaseStats.lastBashResults.push(resultText);
              if (phaseStats.lastBashResults.length > 10) phaseStats.lastBashResults.shift();

              if (toolUseId) {
                deps.bus.publish({
                  type: "run.assistant.tool_result",
                  runId,
                  phaseId,
                  toolUseId,
                  ok: !isError,
                  resultPreview,
                });
                // #97: close the matching span on the OTel bridge
                const bridge = ctx.otelBridges.get(runId);
                if (bridge) {
                  bridge.onToolResult({ toolUseId, ok: !isError, resultPreview });
                }
              }
            }
          }
        }
      }

      // Check control queue between message yields
      if (deps.control.isCancelled(runId)) {
        break;
      }

      // Handle pause — wait until resumed
      while (deps.control.shouldPause(runId)) {
        await deps.repo.updateRunStatus(runId, "paused");
        await sleep(200);
        if (deps.control.isCancelled(runId)) break;
      }
      if (deps.control.isCancelled(runId)) break;

      // Drain injections and emit as ack narration
      const injections = deps.control.popInjections(runId);
      for (const injection of injections) {
        const ackRow = await deps.repo.appendNarration({
          runId,
          phaseId,
          kind: "inject_ack",
          payload: { message: injection },
        });
        await deps.repo.incrementInjectionCount(phaseId);
        deps.bus.publish({
          type: "run.narration",
          runId,
          phaseId,
          kind: "inject_ack",
          payload: { message: injection },
          narrationSeq: Number(ackRow.seq ?? 0),
        });
      }
    }

    // Check if cancelled mid-iteration
    if (deps.control.isCancelled(runId)) {
      currentPhaseId = null;
      deps.narrator.clearPhase(phaseId);
      // #85: persist any cost accumulated before cancellation
      if (phaseCostUsd > 0) {
        void deps.repo.incrementRunCost(runId, phaseCostUsd).catch(() => {});
      }
      await deps.repo.updatePhaseStatus(phaseId, "failed", {
        endedAt: new Date(),
      });
      deps.bus.publish({
        type: "run.phase.ended",
        runId,
        phaseId,
        phase: phaseName,
        phaseIdx,
        status: "failed",
        durationMs: Date.now() - phaseStartedAt.getTime(),
        costUsd: phaseCostUsd,
      });
      return { status: "cancelled", reason: "Run cancelled" };
    }

    // FIX-79: AskUserQuestion intercept — SDK iterator ended due to decision:block.
    // Do NOT mark as completed; hold the phase in awaiting_user and await answers.
    if (phaseAwaitingUserInput && askUserQuestionBatchIds.length > 0) {
      currentPhaseId = null;
      deps.narrator.clearPhase(phaseId);

      // Mark run + phase as awaiting user input
      await deps.repo.updateRunStatus(runId, "awaiting_user");
      await deps.repo.updatePhaseStatus(phaseId, "awaiting_input");

      // Register resumption resolver so answerQuestion can unblock us
      const answeredQuestions = await new Promise<AnsweredQuestion[]>((resolve, reject) => {
        ctx.phaseResumptionResolvers.set(runId, {
          resolve,
          reject,
          questionIds: [...askUserQuestionBatchIds],
          questionTexts: new Map(askUserQuestionTexts),
        });
      });

      return {
        status: "awaiting_user",
        answeredQuestions,
        awaitingPhaseId: phaseId,
      };
    }

  } catch (err) {
    currentPhaseId = null;
    deps.narrator.clearPhase(phaseId);
    // #85: persist any cost accumulated before error
    if (phaseCostUsd > 0) {
      void deps.repo.incrementRunCost(runId, phaseCostUsd).catch(() => {});
    }

    if (err instanceof RunAborted) {
      await deps.repo.updatePhaseStatus(phaseId, "failed", {
        endedAt: new Date(),
      });
      deps.bus.publish({
        type: "run.phase.ended",
        runId,
        phaseId,
        phase: phaseName,
        phaseIdx,
        status: "failed",
        durationMs: Date.now() - phaseStartedAt.getTime(),
        costUsd: phaseCostUsd,
      });
      return { status: "cancelled", reason: "Run aborted" };
    }

    // Unexpected error
    const msg = err instanceof Error ? err.message : String(err);
    await deps.repo.updatePhaseStatus(phaseId, "failed", {
      endedAt: new Date(),
    });
    deps.bus.publish({
      type: "run.phase.ended",
      runId,
      phaseId,
      phase: phaseName,
      phaseIdx,
      status: "failed",
      durationMs: Date.now() - phaseStartedAt.getTime(),
      costUsd: phaseCostUsd,
    });
    return { status: "failed", reason: msg };
  } finally {
    // FIX-A4 / EC-H: always unlock ship gate regardless of success or failure
    if (phaseName === "ship") {
      await deps.repo.setShipGateLocked(runId, false);
    }
  }

  // SDK session completed normally
  currentPhaseId = null;
  deps.narrator.clearPhase(phaseId);

  // Handle POST-phase gates (plan_approval after planning SDK runs)
  const gateType = GATE_PHASES[phaseName];
  if (gateType) {
    // Auto-approve plan if requested
    if (phaseName === "planning" && autoApprovePlan) {
      await deps.repo.updatePhaseStatus(phaseId, "completed", {
        endedAt: new Date(),
        gateType,
        gateState: "approved",
      });
    } else {
      await deps.repo.updateRunStatus(runId, "awaiting_gate");
      await deps.repo.updatePhaseStatus(phaseId, "awaiting_gate", {
        gateType,
        gateState: "requested",
      });

      deps.bus.publish({
        type: "run.gate.requested",
        runId,
        phaseId,
        gateType,
      });

      // Await gate resolution (FIX-A1: awaitGate stores gateType for resolveGate)
      const approved = await helpers.awaitGateFn(ctx, runId, phaseId, gateType);
      if (!approved) {
        await deps.repo.updatePhaseStatus(phaseId, "failed", {
          endedAt: new Date(),
          gateState: "rejected",
        });
        deps.bus.publish({
          type: "run.phase.ended",
          runId,
          phaseId,
          phase: phaseName,
          phaseIdx,
          status: "failed",
          durationMs: Date.now() - phaseStartedAt.getTime(),
          costUsd: 0,
        });
        return { status: "gate_rejected", reason: `${gateType} rejected` };
      }

      await deps.repo.updatePhaseStatus(phaseId, "completed", {
        endedAt: new Date(),
        gateState: "approved",
      });
    }
  } else {
    // Normal completion — mark completed
    // For ship phase: gate was handled pre-phase; mark completed now
    await deps.repo.updatePhaseStatus(phaseId, "completed", {
      endedAt: new Date(),
      ...(phaseName === "ship" ? { gateState: "approved" } : {}),
    });
  }

  const durationMs = Date.now() - phaseStartedAt.getTime();

  // #85: Persist phase cost to runs.cost_usd (fire-and-forget)
  if (phaseCostUsd > 0) {
    void deps.repo.incrementRunCost(runId, phaseCostUsd).catch(() => {});
  }

  // #91: Emit phase report — best-effort, never throws
  try {
    const report: PhaseReport = {
      durationSecs: Math.floor(durationMs / 1000),
      filesWritten: Array.from(phaseStats.filesWritten),
      filesRead: phaseStats.filesReadCount,
      bashCommands: phaseStats.bashCount,
      agentsSpawned: phaseStats.agentsSpawned,
      planSummary: phaseName === "planning" ? extractPlanSummary(phaseStats) : null,
      testsRun: phaseName === "qa" ? extractTestCount(phaseStats) : null,
      testsFailed: phaseName === "qa" ? extractTestFailures(phaseStats) : null,
      prUrl: (phaseName === "review_pr" || phaseName === "ship") ? extractPrUrl(phaseStats) : null,
      commitCount: phaseName === "ship" ? extractCommitCount(phaseStats) : null,
      branch: phaseName === "ship" ? extractBranch(phaseStats) : null,
    };
    // Persist to DB (fire-and-forget — don't block phase end on this; swallow errors)
    deps.repo.setPhaseReport(phaseId, report as unknown as Record<string, unknown>).catch(() => { /* best-effort */ });
    deps.bus.publish({
      type: "run.phase.report",
      runId,
      phaseId,
      phase: phaseName,
      report,
    });
  } catch {
    // Best-effort: never let report extraction fail the phase
  }

  // #97: close phase span on bridge before publishing ended event
  {
    const bridge = ctx.otelBridges.get(runId);
    if (bridge) bridge.onPhaseEnd(phaseName);
  }
  deps.bus.publish({
    type: "run.phase.ended",
    runId,
    phaseId,
    phase: phaseName,
    phaseIdx,
    status: "completed",
    durationMs,
    costUsd: phaseCostUsd,
  });

  // DS-4: phase-transition card
  const nextPhaseIdx = PHASE_CHAIN.indexOf(phaseName) + 1;
  const nextPhase =
    nextPhaseIdx < PHASE_CHAIN.length ? PHASE_CHAIN[nextPhaseIdx] : null;
  if (nextPhase) {
    const transitionMsg = `phase:${phaseName} completed in ${Math.round(durationMs / 1000)}s → phase:${nextPhase} starting`;
    const transRow = await deps.repo.appendNarration({
      runId,
      phaseId,
      kind: "system",
      payload: { message: transitionMsg },
    });
    deps.bus.publish({
      type: "run.narration",
      runId,
      phaseId,
      kind: "system",
      payload: { message: transitionMsg },
      narrationSeq: Number(transRow.seq ?? 0),
    });
  }

  return { status: "completed" };
}
