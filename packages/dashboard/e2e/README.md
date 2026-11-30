# Orchestrate-Tab E2E Tests

Playwright E2E tests for the orchestrate-tab feature. These tests use a mocked SDK
harness so no real Claude Code process is required.

## Running Locally

```bash
# From the repo root:
ARTH_E2E_MOCK_SDK=1 pnpm -C packages/dashboard test:e2e

# Or from packages/dashboard:
ARTH_E2E_MOCK_SDK=1 pnpm test:e2e

# List tests without running them:
ARTH_E2E_MOCK_SDK=1 pnpm -C packages/dashboard exec playwright test --list
```

The webServer block in playwright.config.ts will auto-start the dashboard dev server
if it isn't already running. On first run, allow ~60s for Next.js to compile.

## Preset Scenarios

Six preset scenarios are available from `fixtures/mocked-runner.ts`:

| Function | Description | Used by E2E Scenario |
|----------|-------------|---------------------|
| `happyPath()` | All 5 phases complete successfully | Scenario 1 |
| `qaFailure()` | /qa phase exits with code 1 | Scenario 7 |
| `criticalRedteam()` | Red-team gate halts run | Scenario 8 |
| `injectFlow()` | Implement phase lingers 2s for inject test | Scenario 3 |
| `cancelDuringRun()` | Implement phase lingers 5s for cancel test | Scenario 6 |
| `replan()` | Planning phase completes (reuse for replan path) | Scenario 2 |

## Writing a New Scenario

1. Create a `MockScenario` object with `events` array:

```ts
import { createMockedSdk } from './fixtures/mocked-runner';
import type { MockScenario } from './fixtures/mocked-runner';

const myScenario: MockScenario = {
  events: [
    { type: 'message', msg: { type: 'system', subtype: 'init' } },
    { type: 'message', msg: { type: 'result', subtype: 'success' } },
  ],
};
```

2. Event types:
   - `{ type: 'message', msg }` — yield an SDK message
   - `{ type: 'elicitation', question, questionId, choices? }` — trigger elicitation
   - `{ type: 'stop' }` — fire the Stop hook
   - `{ type: 'exit', code }` — throw process exit error (phase fails)
   - `{ type: 'abort' }` — throw K6 abort error (run cancelled)
   - `{ type: 'delay', ms }` — wait N milliseconds (for timing-sensitive tests)

3. The mocked SDK replays scenarios in call order (call 0 = planning phase,
   call 1 = implement phase, etc.). Use `callIndex` to target a specific phase:

```ts
const failQaOnly: MockScenario = {
  callIndex: 2, // 0=planning, 1=implement, 2=qa
  events: [{ type: 'exit', code: 1 }],
};
```

## Planned E2E Test Cases (9 Scenarios)

From `orchestrate-tab.spec.ts.todo`:

1. **Happy path** — start planning, approve, run all phases, confirm ship → status=completed
2. **Plan rejection / replan** — click Replan, enter new instructions, approve → fresh run
3. **Mid-run inject** — inject instruction during implement → inject_ack narration appears
4. **Mid-run pause + resume** — pause during implement → Paused badge → Resume → continues
5. **AskUserQuestion inline** — inline question card (no modal), submit answer → run continues
6. **Cancel run** — cancel during active phase → status=cancelled, no further phase.started
7. **QA failure → continue** — /qa fails, click "Continue anyway" → QA-skipped badge + completes
8. **Ship gate abort** — ship gate renders, click Abort → status=aborted
9. **Network reconnect + question recovery** — SSE disconnect/reconnect → pending question persists

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ARTH_E2E_MOCK_SDK` | `0` | Set to `1` to use mocked SDK (no real Claude Code) |
| `DATABASE_URL` | (optional) | If set, E2E tests use a real database; otherwise in-memory |
| `BASE_URL` | `http://localhost:3000` | Dashboard URL for Playwright |
| `CI` | unset | When set, webServer starts fresh (reuseExistingServer=false) |
