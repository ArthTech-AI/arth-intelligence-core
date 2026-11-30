/**
 * crash-recovery.spec.ts — Orchestrate-tab E2E: EC-1 SDK crash recovery
 *
 * Scenario 3: EC-1 SDK crash recovery — runner crashes mid-implement → run
 *   marked failed within 10s → UI shows failed state
 *
 * Prerequisites (ARTH_E2E_MOCK_SDK=1):
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319
 *   - Mock SDK harness active (ARTH_E2E_MOCK_SDK=1)
 *   - Fixture: criticalRedteam() or a crash-injection preset that causes runner death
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

// ─── Scenario 3: EC-1 SDK crash recovery ─────────────────────────────────────

test("Scenario 3: EC-1 — SDK crash mid-implement → run marked failed within 10s", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts lands");

  // Arrange: use a fixture preset that injects a fatal crash during /implement.
  // The mock SDK exits with code 1 after 2s, simulating a crash.
  // const { projectId } = await criticalRedteam(page); // reuse crash injection scenario

  const projectId = await freshProject();
  await page.goto(`/project/${projectId}/orchestrate`);

  // Start a run
  await page.getByLabel(/feature description/i).fill("[e2e:crash] Feature to test SDK crash recovery");
  await page.getByRole("button", { name: /start planning/i }).click();

  // Approve plan
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /approve plan/i }).click();

  // Wait for implement to start
  // Phase list renders display labels (implement → "Build"), never raw phase ids.
  await expect(page.getByRole("button", { name: /build phase/i })).toBeVisible({ timeout: 30_000 });

  // Mock SDK crashes — run should transition to failed within 10s of the crash
  await expect(
    page.getByTestId("run-status-announcer").getByText(/mission failed/i)
  ).toBeVisible({ timeout: 15_000 }); // 10s crash + 5s UI propagation budget

  // Confirm the run-detail shows a terminal failed state
  // The status badge or run summary must indicate failure
  const runDetail = page.getByTestId("run-detail");
  await expect(runDetail).toBeVisible();

  // Run summary should render (terminal state view)
  await expect(
    page.getByTestId("run-summary").or(page.getByText(/status.*failed/i))
  ).toBeVisible({ timeout: 5_000 });

  // No further active UI (control bar should be hidden or disabled)
  const controlBar = page.getByTestId("control-bar");
  if (await controlBar.isVisible()) {
    // Control bar may still be visible but all action buttons should be disabled
    const cancelBtn = page.getByRole("button", { name: /cancel run/i });
    if (await cancelBtn.isVisible()) {
      await expect(cancelBtn).toBeDisabled();
    }
  }
});
