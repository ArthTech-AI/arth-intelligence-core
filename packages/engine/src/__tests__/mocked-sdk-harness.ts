/**
 * Mocked-SDK harness — Phase 5 test infrastructure (Task #3).
 *
 * Exports createMockedSdk(scenarios) returning a fake query() function
 * compatible with @anthropic-ai/claude-agent-sdk shape.
 *
 * Each scenario specifies an ordered list of events to emit:
 *   - { type: 'message', msg: SDKMessage }   → yield that message
 *   - { type: 'elicitation', question, id }  → call onElicitation callback
 *   - { type: 'stop' }                        → Stop hook fires
 *   - { type: 'exit', code: number }         → throw with exitCode (crash simulation)
 *   - { type: 'abort' }                       → throw K6-like abort error
 *
 * Usage:
 *   const { query } = createMockedSdk([...scenarios]);
 *   // Pass query to runSdkSession or RunRunner in tests
 */

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

// ─── Scenario event types ──────────────────────────────────────────────────────

export interface ScenarioMessage {
  type: "message";
  msg: Partial<SDKMessage> & { type: string };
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

// ─── Helpers ──────────────────────────────────────────────────────────────────

class K6Error extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "K6";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export interface MockedSdkOptions {
  /** Called when the mock encounters a `{ type: 'elicitation' }` event. */
  onElicitation?: (request: {
    question: string;
    questionId: string;
    choices?: string[];
  }) => Promise<{ action: "reply" | "decline"; reply?: string }>;
}

/**
 * Create a mocked SDK whose query() iterates through scenarios in call order.
 * If there are more calls than scenarios, the last scenario is repeated.
 */
export function createMockedSdk(
  scenarios: MockScenario[],
  opts: MockedSdkOptions = {}
): { query: typeof import("@anthropic-ai/claude-agent-sdk").query } {
  let callCount = 0;

  const query = async function* (
    input: { prompt: string; options?: Record<string, unknown> }
  ): AsyncGenerator<SDKMessage> {
    const callIdx = callCount++;
    // Find matching scenario (by callIndex, or fall back to last scenario)
    const scenario = scenarios.find((s) => s.callIndex === callIdx)
      ?? scenarios[Math.min(callIdx, scenarios.length - 1)];

    if (!scenario) {
      return;
    }

    const hooks = (input.options?.hooks ?? {}) as Record<string, unknown>;
    const onElicit = input.options?.onElicitation as ((req: unknown) => Promise<{ action: string; reply?: string }>) | undefined;

    for (const event of scenario.events) {
      switch (event.type) {
        case "message":
          yield { ...event.msg } as SDKMessage;
          break;

        case "elicitation": {
          // Call the elicitation callback if registered
          const handler = opts.onElicitation ?? onElicit;
          if (handler) {
            await handler({
              question: event.question,
              questionId: event.questionId,
              choices: event.choices,
            });
          }
          break;
        }

        case "stop": {
          // Fire the Stop hook if registered
          const stopHook = (hooks as { Stop?: (payload: unknown) => Promise<unknown> })?.["Stop"];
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

  return { query: query as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query };
}

// ─── Preset scenario builders ─────────────────────────────────────────────────

/** Minimal happy-path scenario: emits one result message then stops. */
export function happyPathScenario(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "message", msg: { type: "assistant" } },
      { type: "message", msg: { type: "result", subtype: "success" } },
      { type: "stop" },
    ],
  };
}

/** Crash scenario: exits with given code after one message. */
export function crashScenario(exitCode = 137): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system" } },
      { type: "exit", code: exitCode },
    ],
  };
}

/** Abort scenario: K6 abort after two messages. */
export function abortScenario(): MockScenario {
  return {
    events: [
      { type: "message", msg: { type: "system" } },
      { type: "message", msg: { type: "assistant" } },
      { type: "abort" },
    ],
  };
}
