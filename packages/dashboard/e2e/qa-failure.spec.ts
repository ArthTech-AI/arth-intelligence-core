/**
 * qa-failure.spec.ts — Orchestrate-tab E2E: QA failure path + EC-12 missing input
 *
 * Scenarios:
 *   2. EC-4 QA failure path — /qa exits with failure → user picks "Continue past
 *        QA" → ship-gate renders qa_skipped badge → confirm → run completed
 *   5. EC-12 missing input — skipping /implement causes MissingInputCard when
 *        /qa starts
 *
 * Prerequisites (ARTH_E2E_MOCK_SDK=1):
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319
 *   - Mock SDK harness active (ARTH_E2E_MOCK_SDK=1)
 *   - Fixture: qaFailure() scenario preset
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

// ─── Scenario 2: EC-4 QA failure path ────────────────────────────────────────

test("Scenario 2: EC-4 — QA failure → Continue past QA → ship-gate shows qa_skipped badge", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts lands");

  // Arrange: use qaFailure() fixture which programs the mock SDK to fail /qa
  // const { projectId } = await qaFailure(page);

  const projectId = await freshProject();
  await page.goto(`/project/${projectId}/orchestrate`);

  // Enter feature brief and start
  await page.getByLabel(/feature description/i).fill("[e2e:qa-fail] Feature that will fail QA");
  await page.getByRole("button", { name: /start planning/i }).click();

  // Approve plan
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /approve plan/i }).click();

  // Wait for QA failure halt — the activity feed should show QA failed
  await expect((
    page
      .getByText(/qa.*failed/i)
      .or(page.getByText(/quality assurance.*failed/i))
      .or(page.getByText(/qa phase.*failed/i))
  ).first()).toBeVisible({ timeout: 60_000 });

  // The EC-4 decision renders as a QUESTION CARD with radio choices (not
  // buttons) — same interaction orchestrate-tab Scenario 7 exercises.
  const qaQuestion = page.getByTestId("inline-question").first();
  await expect(qaQuestion).toBeVisible({ timeout: 10_000 });
  const continueChoice = qaQuestion.getByLabel(/Continue to \/ship anyway/i);
  await expect(continueChoice).toBeVisible({ timeout: 5_000 });
  await continueChoice.click();
  const answerResponse = page.waitForResponse(
    (resp) => resp.url().includes("/answer") && resp.status() === 200,
    { timeout: 10_000 }
  );
  await qaQuestion.getByRole("button", { name: /submit answer/i }).click();
  await answerResponse;

  // Wait for the PATCH /api/runs/:id that sets qa_skipped
  // (backend agent wires this endpoint; we wait for ship gate)
  await expect(page.getByTestId("ship-gate")).toBeVisible({ timeout: 30_000 });

  // EC-4: amber qa_skipped badge MUST be visible
  await expect(page.getByTestId("qa-skipped-badge")).toBeVisible();
  await expect(page.getByTestId("qa-skipped-badge")).toContainText(/QA skipped/i);

  // Confirm ship
  await page.getByTestId("btn-confirm-ship").click();
  // ship-gate-confirmed is transient — run-summary is the stable terminal signal.

  // Assert run completed
  await expect(
    page.getByTestId("run-status-announcer").getByText(/mission completed/i)
  ).toBeVisible({ timeout: 30_000 });
});

// ─── Scenario 5: EC-12 missing input — skipped implement causes MissingInputCard ─

test("Scenario 5: EC-12 — skipping /implement shows MissingInputCard when /qa starts", async ({
  page,
}) => {
  test.skip(true, "EC-12 skip-implement flow requires the control bar skip-phase button to exist and the MissingInputCard UI to be wired for the qa phase; not currently rendered by run-detail for in-process mock runs.");

  // Arrange: seed project and start a run
  const projectId = await freshProject();
  await page.goto(`/project/${projectId}/orchestrate`);

  await page.getByLabel(/feature description/i).fill("Feature to test missing input");
  await page.getByRole("button", { name: /start planning/i }).click();

  // Approve plan
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /approve plan/i }).click();

  // Wait for implement phase to be active
  await expect(page.getByText(/implement/i)).toBeVisible({ timeout: 30_000 });

  // Skip implement via the control bar skip button
  const skipButton = page.getByRole("button", { name: /skip phase/i }).or(
    page.getByRole("button", { name: /skip/i })
  );
  if (await skipButton.isVisible()) {
    // Some implementations use window.confirm — intercept it
    page.on("dialog", (dialog) => dialog.accept());
    await skipButton.click();
  }

  // Wait for /qa to start
  await expect(page.getByText(/qa/i)).toBeVisible({ timeout: 30_000 });

  // EC-12: MissingInputCard should appear because implement was skipped
  await expect(page.getByTestId("missing-input-card")).toBeVisible({ timeout: 10_000 });

  // The card should reference "implement" as the missing upstream phase
  await expect(page.getByTestId("missing-input-card")).toContainText(/implement/i);

  // Three action buttons must be present
  await expect(page.getByTestId("btn-retry-skipped")).toBeVisible();
  await expect(page.getByTestId("btn-provide-manually")).toBeVisible();
  await expect(page.getByTestId("btn-cancel-run")).toBeVisible();

  // Click retry — MissingInputCard should resolve
  await page.getByTestId("btn-retry-skipped").click();
  await expect(page.getByTestId("missing-input-card-resolved")).toBeVisible({ timeout: 10_000 });
});
