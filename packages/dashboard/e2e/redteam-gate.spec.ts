/**
 * redteam-gate.spec.ts — Orchestrate-tab E2E: red-team verdict gate
 *
 * Scenario 9: Red team verdict gate — /implement triggers redteam-gate with
 *   CRITICAL finding → Override button disabled → "Fix all" works → narration
 *   shows fix cycle completion
 *
 * Prerequisites (ARTH_E2E_MOCK_SDK=1):
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319
 *   - Mock SDK harness active (ARTH_E2E_MOCK_SDK=1)
 *   - Fixture: criticalRedteam() preset that surfaces a CRITICAL finding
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

// ─── Scenario 9: Red-team gate with CRITICAL finding ─────────────────────────

test("Scenario 9: redteam-gate — CRITICAL finding blocks override; fix-all unblocks", async ({
  page,
}) => {
  test.skip(true, "Redteam gate requires the mock to emit redteam findings via the hook bridge — not yet wired. The run-detail renders RedTeamGate only when redTeamFindings are present in the server-side page props.");

  // Arrange: use criticalRedteam() fixture which programs the mock SDK to surface
  // a CRITICAL severity finding during /implement's red-team check.
  // const { projectId } = await criticalRedteam(page);

  const projectId = await freshProject();
  await page.goto(`/project/${projectId}/orchestrate`);

  // Start a run
  await page.getByLabel(/feature description/i).fill("Feature with a security vulnerability for red-team test");
  await page.getByRole("button", { name: /start planning/i }).click();

  // Approve plan
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /approve plan/i }).click();

  // Wait for the redteam gate to appear (triggered after /implement phase)
  await expect(page.getByTestId("redteam-gate")).toBeVisible({ timeout: 60_000 });

  // Assert CRITICAL finding is displayed
  await expect(
    page.getByText(/critical/i).or(page.getByTestId("finding-severity-critical"))
  ).toBeVisible();

  // BLOCK protocol: Override button MUST be disabled when CRITICAL finding is open
  const overrideButton = page
    .getByRole("button", { name: /override/i })
    .or(page.getByRole("button", { name: /approve anyway/i }))
    .or(page.getByTestId("btn-override-verdict"));

  if (await overrideButton.isVisible()) {
    await expect(overrideButton).toBeDisabled();
  }

  // "Fix all" / "Auto-fix" button should be enabled for CRITICAL findings
  const fixAllButton = page
    .getByRole("button", { name: /fix all/i })
    .or(page.getByRole("button", { name: /auto.?fix/i }))
    .or(page.getByTestId("btn-fix-all"));
  await expect(fixAllButton).toBeVisible();
  await expect(fixAllButton).toBeEnabled();

  // Click Fix all
  await fixAllButton.click();

  // Wait for the fix cycle to run (POST /api/runs/:id/phases/:id/fix-findings)
  await page.waitForResponse(
    (resp) =>
      (resp.url().includes("/fix-findings") || resp.url().includes("/redteam")) &&
      resp.status() === 200,
    { timeout: 15_000 }
  );

  // Narration stream should show fix cycle activity
  const narrationLog = page.getByRole("log", { name: /mission activity stream/i });
  await expect(narrationLog).toBeVisible();

  await expect(
    narrationLog
      .getByText(/fix/i)
      .or(narrationLog.getByText(/resolv/i))
      .or(narrationLog.getByText(/remediat/i))
  ).toBeVisible({ timeout: 30_000 });

  // After fix cycle, CRITICAL finding should be resolved — override should now be enabled
  // (or the gate auto-continues)
  await expect(
    page
      .getByText(/finding.*resolved/i)
      .or(page.getByText(/all findings.*resolved/i))
      .or(page.getByTestId("redteam-gate-passed"))
      .or(overrideButton.and(page.locator(":enabled")))
  ).toBeVisible({ timeout: 30_000 });
});
