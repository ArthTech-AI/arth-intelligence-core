/**
 * control-actions.spec.ts — Orchestrate-tab E2E: inject, replan, cancel
 *
 * Scenarios:
 *   6. Inject flow — DS-6 two-step: click Inject → compose message →
 *        acknowledge → narration shows inject_ack
 *   7. Replan flow — during /implement, click Replan → confirm → new
 *        planning phase started
 *   8. Cancel flow — during active run, click Cancel → terminal state with
 *        cancelled status
 *
 * Prerequisites (ARTH_E2E_MOCK_SDK=1):
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319
 *   - Mock SDK harness active (ARTH_E2E_MOCK_SDK=1)
 *   - Fixtures: injectFlow(), replan(), cancelDuringRun() presets
 *
 * Unblock: implement e2e/fixtures/mocked-runner.ts (backend agent task).
 */

import { test, expect } from "@playwright/test";
import { seedTestProject, freshProject } from "./fixtures/test-db";

// Guard: flip to true once fixtures/mocked-runner.ts drives a real run through the UI.
const MOCK_SDK_READY = true;

test.beforeAll(async () => {
  await seedTestProject();
});

// ─── Shared helper: start a run and approve the plan ─────────────────────────

async function startRunAndApprovePlan(
  page: import("@playwright/test").Page,
  brief: string
) {
  const projectId = await freshProject();
  await page.goto(`/project/${projectId}/orchestrate`);
  await page.getByLabel(/feature description/i).fill(brief);
  await page.getByRole("button", { name: /start planning/i }).click();
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /approve plan/i }).click();
  // Wait for implement to be active
  // Phase list renders display labels (implement → "Build"), never raw phase ids.
  await expect(page.getByRole("button", { name: /build phase/i })).toBeVisible({ timeout: 30_000 });
}

// ─── Scenario 6: Inject flow (DS-6 two-step) ─────────────────────────────────

test("Scenario 6: inject flow — DS-6 two-step → inject_ack appears in narration", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts lands");

  await startRunAndApprovePlan(page, "[e2e:inject] Feature to test inject flow");

  // Click Inject button in control bar (DS-6: first step)
  const injectButton = page
    .getByRole("button", { name: /inject/i })
    .or(page.getByTestId("btn-inject"));
  await expect(injectButton).toBeVisible({ timeout: 10_000 });
  await injectButton.click();

  // DS-6: second step — inject input panel should appear
  const injectInput = page.getByTestId("inject-input");
  await expect(injectInput).toBeVisible({ timeout: 5_000 });

  // Type the inject message — inject-input is the panel CONTAINER; the
  // textarea inside carries aria-label "Instruction to inject".
  await page.getByLabel("Instruction to inject").fill("Focus on the edge cases in the CSV export logic");

  // DS-6 two-step send: first click arms the confirm state, second click POSTs.
  await page.getByTestId("inject-send-button").click();
  await expect(page.getByTestId("inject-confirm-button")).toBeVisible({ timeout: 3_000 });

  // Register BEFORE the click (a post-click register can miss the response);
  // the inject route returns 202 Accepted, not 200.
  const injectResponse = page.waitForResponse(
    (resp) => resp.url().includes("/inject") && resp.status() === 202,
    { timeout: 10_000 }
  );
  await page.getByTestId("inject-confirm-button").click();
  await injectResponse;

  // Assert the inject_ack narration card lands in the story stream — same
  // stable testid orchestrate-tab Scenario 3 asserts (the redesigned UI has
  // per-phase activity logs, not a single "run activity stream" region).
  const storyStream = page.getByTestId("story-stream");
  await expect(storyStream).toBeVisible();
  await expect(
    storyStream.getByTestId("narration-card-inject_ack").first()
  ).toBeVisible({ timeout: 15_000 });
});

// ─── Scenario 7: Replan flow ──────────────────────────────────────────────────

test("Scenario 7: replan — during /implement, replan triggers new planning phase", async ({
  page,
}) => {
  test.skip(true, "Replan API starts a new run at a new URL; test expects plan-gate to reappear on the same page which requires SPA navigation to the new run's /runs/:newRunId. Not yet implemented.");

  await startRunAndApprovePlan(page, "Feature to test replan");

  // Accept the window.confirm that the replan button triggers
  page.on("dialog", (dialog) => dialog.accept());

  // Click Replan in control bar
  const replanButton = page
    .getByRole("button", { name: /replan/i })
    .or(page.getByTestId("btn-replan"));
  await expect(replanButton).toBeVisible({ timeout: 10_000 });
  await replanButton.click();

  // Wait for the replan POST to complete
  await page.waitForResponse(
    (resp) => resp.url().includes("/replan") && resp.status() === 200,
    { timeout: 10_000 }
  );

  // Assert a new planning phase starts — phase-progress should show planning active again
  await expect(
    page.getByText(/planning/i).or(page.getByTestId("plan-gate"))
  ).toBeVisible({ timeout: 30_000 });
});

// ─── Scenario 8: Cancel flow ──────────────────────────────────────────────────

test("Scenario 8: cancel — during active run, cancel → terminal state cancelled", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts lands");

  await startRunAndApprovePlan(page, "[e2e:cancel] Feature to test cancel");

  // Accept any window.confirm cancel dialogs
  page.on("dialog", (dialog) => dialog.accept());

  // Click Cancel in the control bar
  const cancelButton = page
    .getByRole("button", { name: /cancel run/i })
    .or(page.getByRole("button", { name: /cancel/i }))
    .or(page.getByTestId("btn-cancel-run"));
  await expect(cancelButton).toBeVisible({ timeout: 10_000 });
  await cancelButton.click();

  // Wait for the cancel POST to complete
  await page.waitForResponse(
    (resp) => resp.url().includes("/cancel") && resp.status() === 200,
    { timeout: 10_000 }
  );

  // Assert run transitions to cancelled terminal state
  await expect(
    page.getByTestId("run-status-announcer").getByText(/mission cancelled/i)
  ).toBeVisible({ timeout: 15_000 });

  // No further phase events should appear (run is terminal)
  // Control bar active actions should be hidden/disabled
  const controlBar = page.getByTestId("control-bar");
  if (await controlBar.isVisible()) {
    await expect(page.getByRole("button", { name: /cancel run/i })).not.toBeVisible();
  }
});
