/**
 * mocked-runner.cjs — CommonJS runtime shim loaded by runs-runtime.ts when
 * ARTH_E2E_MOCK_SDK=1.  This file is the JavaScript counterpart to
 * mocked-runner.ts; Playwright specs import from the .ts version (for types),
 * while runs-runtime loads this .cjs version at runtime via eval("require")
 * so that Next.js webpack does not try to bundle or analyse it.
 *
 * Keep the scenario logic in sync with mocked-runner.ts.
 */

"use strict";

// ─── Internal helpers ─────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Parse the [e2e:xxx] scenario marker from the prompt. */
function parseScenario(prompt) {
  const match = prompt.match(/\[e2e:([\w-]+)\]/);
  return match ? match[1] : "happy";
}

/** Parse the phase command from the marked prompt. */
function parsePhaseCmd(prompt) {
  const match = prompt.match(/<\/arth_run_id>\n\/([\w-]+)/);
  return match ? match[1] : "planning";
}

/** Return scripted events for a given (scenario, phaseCmd) pair. */
function getScenarioEvents(scenario, phaseCmd) {
  const success = [
    { type: "message", msg: { type: "result", subtype: "success" } },
    { type: "stop" },
  ];

  if ((scenario === "qa-fail" || scenario === "qa_fail") && phaseCmd === "qa") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "exit", code: 1 },
    ];
  }

  if (scenario === "cancel" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "delay", ms: 5000 },
      ...success,
    ];
  }

  if (scenario === "inject" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      // 8s window: open panel → fill → two-step confirm → POST must land before
      // the phase ends; 5s flaked on slower CI runners. Keep in sync with mocked-runner.ts.
      { type: "delay", ms: 8000 },
      ...success,
    ];
  }

  if (scenario === "pause" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "delay", ms: 3000 },
      ...success,
    ];
  }

  if (scenario === "ask" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      {
        type: "elicitation",
        question: "Which output format do you prefer for the CSV export?",
        questionId: "qid-ask-" + Date.now(),
      },
    ];
  }

  if ((scenario === "sse-reconnect" || scenario === "sse_reconnect") && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      {
        type: "elicitation",
        question: "Which CSV delimiter should be used?",
        questionId: "qid-sse-" + Date.now(),
      },
      { type: "delay", ms: 4000 },
    ];
  }

  if (scenario === "crash" && phaseCmd === "implement") {
    return [
      { type: "message", msg: { type: "system", subtype: "init" } },
      { type: "exit", code: 1 },
    ];
  }

  // Default: all other (scenario, phaseCmd) pairs — emit a brief delay before
  // success so SSE events are flushed to the browser progressively rather than
  // all in one TCP burst. Without this, the Node.js HTTP drain loop publishes
  // all phase events before the socket write-buffer flushes, meaning the browser
  // receives events for implement/qa/review_pr/ship in a single chunk after the
  // test's 60s timeout has already fired. 300ms is long enough for the socket
  // to flush but short enough not to slow the test suite materially.
  return [{ type: "delay", ms: 300 }, ...success];
}

// ─── installMockedSdkAdapter ──────────────────────────────────────────────────

/**
 * Install the mocked SDK adapter with goal-based scenario dispatch.
 * Called by runs-runtime.ts when ARTH_E2E_MOCK_SDK=1.
 */
function installMockedSdkAdapter(_opts) {
  async function* query(input) {
    const scenario = parseScenario(input.prompt);
    const phaseCmd = parsePhaseCmd(input.prompt);
    const events = getScenarioEvents(scenario, phaseCmd);

    const hooksObj = (input.options && input.options["hooks"]) || {};
    const onElicit = input.options && input.options["onElicitation"];

    for (const event of events) {
      if (event.type === "message") {
        yield Object.assign({}, event.msg);
      } else if (event.type === "elicitation") {
        if (typeof onElicit === "function") {
          // onElicitation(request, options) — hook-bridge expects request.message
          // (not request.question) and an options.signal for abort support.
          const dummySignal = new AbortController().signal;
          await onElicit({
            message: event.question,
            questionId: event.questionId,
            choices: event.choices,
          }, { signal: dummySignal });
        }
      } else if (event.type === "stop") {
        const stopHook = hooksObj["Stop"];
        if (typeof stopHook === "function") {
          await stopHook({
            hook_event_name: "Stop",
            stop_hook_active: false,
            last_assistant_message: "",
          });
        }
      } else if (event.type === "exit") {
        const err = new Error("Process exited with code " + event.code);
        err.exitCode = event.code;
        throw err;
      } else if (event.type === "abort") {
        const err = new Error("Claude Code process aborted by user");
        err.name = "K6";
        throw err;
      } else if (event.type === "delay") {
        await sleep(event.ms);
      }
    }
  }

  globalThis.__arth_e2e_sdk_factory = query;
}

module.exports = { installMockedSdkAdapter };
