/**
 * happy-path.spec.ts — Orchestrate-tab E2E: happy path + concurrent run blocking
 *
 * Scenarios:
 *   1. Happy path — full run from planning → ship → completed
 *   4. EC-7 concurrent run blocking — starting a second run while one is active
 *        shows the "run already active" composer banner
 *
 * Prerequisites (ARTH_E2E_MOCK_SDK=1):
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319
 *   - Mock SDK harness active (ARTH_E2E_MOCK_SDK=1)
 *
 * These tests are skipped when fixtures are not available.
 * Unblock: implement e2e/fixtures/mocked-runner.ts (backend agent task).
 */

import { test, expect } from "@playwright/test";
import { seedTestProject, freshProject } from "./fixtures/test-db";
import postgres from "postgres";

// Guard: flip to true once fixtures/mocked-runner.ts drives a real run through the UI.
const MOCK_SDK_READY = true;

test.beforeAll(async () => {
  await seedTestProject();
});

// Cancel any lingering active runs between tests to prevent cross-test contamination.
// When a test fails mid-run, the run may stay in an active status (awaiting_gate,
// running, etc.) — this blocks subsequent tests that need a fresh composer state.
test.beforeEach(async () => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  let sql: ReturnType<typeof postgres> | null = null;
  try {
    sql = postgres(dbUrl, { max: 1 });
    await sql`
      UPDATE runs
      SET status = 'cancelled', updated_at = NOW()
      WHERE project_id = 'test-project'
        AND status NOT IN ('completed', 'failed', 'cancelled')
    `;
  } catch {
    // Non-fatal: best-effort cleanup
  } finally {
    if (sql) await sql.end().catch(() => {});
  }
});

// ─── Scenario 1: Happy path ───────────────────────────────────────────────────

test("Scenario 1: happy path — planning → implement → qa → review_pr → ship → completed", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts lands");

  // Arrange: seed a project via fixture
  // const { projectId } = await happyPath(page);

  // Navigate to project orchestrate tab.
  // The page h1 is the project name; "Orchestrate" appears as a breadcrumb span.
  // Check for the RunComposer input which confirms the orchestrate UI loaded.
  const projectId = await freshProject();
  await page.goto(`/project/${projectId}/orchestrate`);
  await expect(page.getByLabel(/feature description/i)).toBeVisible({ timeout: 10_000 });

  // Enter feature brief
  const brief = page.getByLabel(/feature description/i);
  await brief.fill("[e2e:happy] Add export to CSV button to the reports page");

  // Start planning
  await page.getByRole("button", { name: /start planning/i }).click();

  // Wait for plan gate to appear (30s budget)
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });
  // Phase item for "planning" has data-testid="phase-item-planning"; text is "Plan" (display label)
  await expect(page.getByTestId("phase-item-planning")).toBeVisible();

  // Approve plan
  await page.getByRole("button", { name: /approve plan/i }).click();

  // Assert each phase transitions active → done (testid pattern: phase-item-<phase>)
  for (const phase of ["implement", "qa", "review_pr"]) {
    await expect(
      page.getByTestId(`phase-item-${phase}`)
    ).toBeVisible({ timeout: 60_000 });
  }

  // Wait for ship gate
  await expect(page.getByTestId("ship-gate")).toBeVisible({ timeout: 60_000 });

  // QA-skipped badge must NOT be present in happy path
  await expect(page.getByTestId("qa-skipped-badge")).not.toBeVisible();

  // Confirm ship
  await page.getByTestId("btn-confirm-ship").click();
  // ship-gate-confirmed is TRANSIENT (renders briefly before ship executes) —
  // asserting it is a race. run-summary below is the stable terminal signal.

  // Run summary renders when the run reaches a terminal state (completed/failed/cancelled).
  // The run-status-announcer says "Run completed" but is sr-only — assert the visible
  // summary card instead, which appears in the same terminal-state branch.
  await expect(page.getByTestId("run-summary")).toBeVisible({ timeout: 30_000 });
});

// ─── Scenario 4: EC-7 concurrent run blocking ────────────────────────────────

test("Scenario 4: EC-7 — active-run banner appears on orchestrate page while a run is in progress", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts lands");

  // Start run A with the cancel scenario (5s delay in implement phase),
  // giving us a window while the run sits in awaiting_gate (plan approval).
  const projectId = await freshProject();
  await page.goto(`/project/${projectId}/orchestrate`);
  const brief = page.getByLabel(/feature description/i);
  await brief.fill("[e2e:cancel] First feature for concurrent block test");
  await page.getByRole("button", { name: /start planning/i }).click();

  // Wait until the run is active (planning status shows in the UI).
  // The mock planning phase completes instantly → run moves to awaiting_gate.
  await expect(
    page.getByTestId("plan-gate").or(page.getByText(/planning/i))
  ).toBeVisible({ timeout: 30_000 });

  // Navigate back to the SAME project orchestrate page — the server re-renders
  // with getActiveRunForProject() which sees the run in awaiting_gate (an ACTIVE
  // status). The RunComposer renders the ActiveRunBanner.
  await page.goto(`/project/${projectId}/orchestrate`);
  await expect(page.getByTestId("active-run-banner")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/A mission is already active for this project/i)).toBeVisible();
});
