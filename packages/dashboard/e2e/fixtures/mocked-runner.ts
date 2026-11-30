/**
 * mocked-runner.ts — E2E test fixture providing a mocked SDK harness.
 *
 * Self-contained: does NOT import from engine src/ paths (which are not
 * part of the published @arth/engine public API).
 *
 * Provides installMockedSdkAdapter() used by runs-runtime.ts when
 * ARTH_E2E_MOCK_SDK=1, and preset scenario builders for E2E tests.
 *
 * Usage in Playwright tests:
 *   import { happyPath, qaFailure } from './fixtures/mocked-runner';
 *   // The harness is pre-installed via ARTH_E2E_MOCK_SDK=1 env var
 */

// ─── Scenario event types ─────────────────────────────────────────────────────

export interface ScenarioMessage {
  type: "message";
  msg: Record<string, unknown>;
}

export interface ScenarioElicitation {
  type: "elicitation";
  question: string;
  questionId: string;
  choices?: string[];
}

export interface ScenarioStop {
  type: "stop";
}

export interface ScenarioExit {
  type: "exit";
  code: number;
}

export interface ScenarioAbort {
  type: "abort";
}

export interface ScenarioDelay {
  type: "delay";
  ms: number;
}

export type ScenarioEvent =
  | ScenarioMessage
  | ScenarioElicitation
  | ScenarioStop
  | ScenarioExit
  | ScenarioAbort
  | ScenarioDelay;

export interface MockScenario {
  /** Identifies which invocation this scenario handles (0-indexed call order). */
  callIndex?: number;
  events: ScenarioEvent[];
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

class K6Error extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "K6";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── createMockedSdk factory ──────────────────────────────────────────────────

/**
 * Create a mocked SDK whose query() iterates through scenarios in call order.
 * If there are more calls than scenarios, the last scenario is repeated.
 *
 * The returned query function is compatible with the sdk-adapter's iterator shape.
 */
export function createMockedSdk(scenarios: MockScenario[]): {
  query: (input: { prompt: string; options?: Record<string, unknown> }) => AsyncGenerator<Record<string, unknown>>;
} {
  let callCount = 0;

  const query = async function* (
    input: { prompt: string; options?: Record<string, unknown> }
  ): AsyncGenerator<Record<string, unknown>> {
    const callIdx = callCount++;
    const scenario = scenarios.find((s) => s.callIndex === callIdx)
      ?? scenarios[Math.min(callIdx, scenarios.length - 1)];

    if (!scenario) return;

    const hooks = (input.options?.hooks ?? {}) as Record<string, unknown>;
    const onElicit = input.options?.onElicitation as
      | ((req: unknown) => Promise<{ action: string; reply?: string }>)
      | undefined;

    for (const event of scenario.events) {
      switch (event.type) {
        case "message":
          yield { ...event.msg };
          break;

        case "elicitation": {
          if (onElicit) {
            await onElicit({
              question: event.question,
              questionId: event.questionId,
              choices: event.choices,
            });
          }
          break;
        }

        case "stop": {
          const stopHook = (hooks as { Stop?: (p: unknown) => Promise<unknown> })?.["Stop"];
          if (typeof stopHook === "function") {
            await stopHook({
              hook_event_name: "Stop",
              stop_hook_active: false,
              last_assistant_message: "",
            });
          }
          break;
        }

        case "exit": {
          const err = new Error(`Process exited with code ${event.code}`);
          (err as unknown as Record<string, unknown>)["exitCode"] = event.code;
          throw err;
        }

        case "abort": {
          throw new K6Error("Claude Code process aborted by user");
        }

        case "delay": {
          await sleep(event.ms);
          break;
        }
      }
    }
  };

  return { query };
}

// ─── Preset E2E scenario builders ────────────────────────────────────────────
//
// These scenarios drive the orchestrate-tab UI test cases.

/**
 * Scenario 1: Happy path — all phases complete successfully.
 * Used in E2E Scenario 1 (start → approve → all phases → ship).
 */
export function happyPath(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "message", msg: { type: "assistant" } },
      { type: "message", msg: { type: "result", subtype: "success" } },
      { type: "stop" },
    ],
  };
}

/**
 * Scenario 2: QA failure — /qa phase exits with code 1.
 * Used in E2E Scenario 7 (QA failure → continue with QA-skipped badge).
 */
export function qaFailure(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "message", msg: { type: "assistant" } },
      { type: "exit", code: 1 },
    ],
  };
}

/**
 * Scenario 3: Critical red-team finding — run completes but gate halts it.
 * Used in E2E Scenario 8 (ship gate abort).
 */
export function criticalRedteam(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "message", msg: { type: "result", subtype: "success" } },
      { type: "stop" },
    ],
  };
}

/**
 * Scenario 4: Inject flow — implement phase lingers 2s so inject can fire.
 * Used in E2E Scenario 3 (mid-run inject).
 */
export function injectFlow(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "delay", ms: 2000 },
      { type: "message", msg: { type: "result", subtype: "success" } },
      { type: "stop" },
    ],
  };
}

/**
 * Scenario 5: Cancel during run — implement phase lingers 5s.
 * Used in E2E Scenario 6 (cancel run).
 */
export function cancelDuringRun(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "delay", ms: 5000 },
      { type: "message", msg: { type: "result", subtype: "success" } },
      { type: "stop" },
    ],
  };
}

/**
 * Scenario 6: Replan — planning completes for reuse in the replan test.
 * Used in E2E Scenario 2 (plan rejection → replan).
 */
export function replan(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "message", msg: { type: "result", subtype: "success" } },
      { type: "stop" },
    ],
  };
}

// ─── Scenario dispatch helpers ────────────────────────────────────────────────

/** Parse the [e2e:xxx] scenario marker from the prompt. */
function parseScenario(prompt: string): string {
  const match = prompt.match(/\[e2e:([\w-]+)\]/);
  return match?.[1] ?? "happy";
}

/** Parse the phase command from the marked prompt ("<arth_run_id>...\n/phase-cmd goal"). */
function parsePhaseCmd(prompt: string): string {
  const match = prompt.match(/<\/arth_run_id>\n\/([\w-]+)/);
  return match?.[1] ?? "planning";
}

/** Return the scripted events for a given (scenario, phaseCmd) pair. */
function getScenarioEvents(scenario: string, phaseCmd: string): ScenarioEvent[] {
  const success: ScenarioEvent[] = [
    { type: "message", msg: { type: "result", subtype: "success" } },
    { type: "stop" },
  ];

  // QA failure: qa phase exits with code 1, triggering EC-4 failure decision flow
  if ((scenario === "qa-fail" || scenario === "qa_fail") && phaseCmd === "qa") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "exit", code: 1 },
    ];
  }

  // Cancel: implement lingers 5s so the cancel POST can fire mid-run
  if (scenario === "cancel" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "delay", ms: 5000 },
      ...success,
    ];
  }

  // Inject: implement lingers 8s — the UI needs time for open-panel → fill →
  // two-step confirm → POST before the phase ends (2s flaked in CI/Playwright).
  if (scenario === "inject" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "delay", ms: 8000 },
      ...success,
    ];
  }

  // Pause: implement lingers 3s so pause/resume control actions can fire
  if (scenario === "pause" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "delay", ms: 3000 },
      ...success,
    ];
  }

  // Ask (AskUserQuestion / MCP elicitation): implement emits an elicitation
  // that halts the phase until the user answers. The onElicitation callback
  // opens a question row and waits; the UI shows the inline-question card.
  if (scenario === "ask" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      {
        type: "elicitation",
        question: "Which output format do you prefer for the CSV export?",
        questionId: `qid-ask-${Date.now()}`,
      },
    ];
  }

  // SSE-reconnect: implement emits elicitation then lingers for network drop simulation
  if ((scenario === "sse-reconnect" || scenario === "sse_reconnect") && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      {
        type: "elicitation",
        question: "Which CSV delimiter should be used?",
        questionId: `qid-sse-${Date.now()}`,
      },
      { type: "delay", ms: 4000 },
    ];
  }

  // Crash: implement exits with code 1 (simulates SDK crash → phase failed → run failed)
  if (scenario === "crash" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "exit", code: 1 },
    ];
  }

  // All other (scenario, phase) combos: simple success
  return success;
}

// ─── installMockedSdkAdapter hook ─────────────────────────────────────────────
//
// Called by runs-runtime.ts when ARTH_E2E_MOCK_SDK=1.
// Stores the factory on globalThis so sdk-adapter picks it up at call time.

/**
 * Install the mocked SDK adapter with goal-based scenario dispatch.
 * Parses the [e2e:xxx] scenario marker and phase command from the prompt
 * to select the appropriate scripted event sequence per phase invocation.
 *
 * Individual E2E tests can replace __arth_e2e_sdk_factory on globalThis with
 * a custom factory for scenario-specific behaviour.
 */
export function installMockedSdkAdapter(_opts: { runner: unknown }): void {
  const query = async function* (
    input: { prompt: string; options?: Record<string, unknown> }
  ): AsyncGenerator<Record<string, unknown>> {
    const scenario = parseScenario(input.prompt);
    const phaseCmd = parsePhaseCmd(input.prompt);
    const events = getScenarioEvents(scenario, phaseCmd);

    const hooksObj = (input.options?.["hooks"] ?? {}) as Record<string, unknown>;
    const onElicit = input.options?.["onElicitation"] as
      | ((req: unknown) => Promise<{ action: string; reply?: string }>)
      | undefined;

    for (const event of events) {
      switch (event.type) {
        case "message":
          yield { ...event.msg };
          break;

        case "elicitation": {
          if (onElicit) {
            await onElicit({
              question: event.question,
              questionId: event.questionId,
              choices: event.choices,
            });
          }
          break;
        }

        case "stop": {
          const stopHook = (hooksObj as { Stop?: (p: unknown) => Promise<unknown> })?.["Stop"];
          if (typeof stopHook === "function") {
            await stopHook({
              hook_event_name: "Stop",
              stop_hook_active: false,
              last_assistant_message: "",
            });
          }
          break;
        }

        case "exit": {
          const err = new Error(`Process exited with code ${event.code}`);
          (err as unknown as Record<string, unknown>)["exitCode"] = event.code;
          throw err;
        }

        case "abort": {
          throw new K6Error("Claude Code process aborted by user");
        }

        case "delay": {
          await sleep(event.ms);
          break;
        }
      }
    }
  };

  // Store factory on globalThis so sdk-adapter can read it without a circular import.
  (globalThis as Record<string, unknown>)["__arth_e2e_sdk_factory"] = query;
}
