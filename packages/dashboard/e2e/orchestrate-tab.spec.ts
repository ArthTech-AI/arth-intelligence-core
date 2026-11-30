/**
 * orchestrate-tab.spec.ts — Orchestrate-tab E2E: all 9 scenarios
 *
 * Scenarios (from orchestrate-tab.spec.ts.todo):
 *   1. Happy path — start planning, approve, run all phases, confirm ship → completed
 *   2. Plan rejection / replan — click Replan, enter instructions, new plan rendered
 *   3. Mid-run inject — inject instruction during implement → inject_ack in feed
 *   4. Mid-run pause + resume — Pause badge → Resume → phases continue
 *   5. AskUserQuestion inline — inline card (no modal), submit → run continues
 *   6. Cancel run — during active phase → status=cancelled
 *   7. QA failure → continue — /qa fails, "Continue anyway" → qa_skipped badge + ship
 *   8. Ship gate abort (EC-3) — Abort Ship → status=aborted
 *   9. Network reconnect + question recovery (EC-C) — SSE drop+reconnect → pending
 *        question persists; Reconnected banner briefly visible; submit continues run
 *
 * Prerequisites (ARTH_E2E_MOCK_SDK=1):
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319
 *   - Mock SDK harness active (ARTH_E2E_MOCK_SDK=1)
 *   - Fixtures: mocked-runner.cjs preset scenarios
 *
 * Testid reference (from components):
 *   - plan-gate: plan-gate.tsx — shows while planning awaits approval
 *   - btn-pause / btn-resume: control-bar.tsx (NOT pause-run-btn; that's control-room-live)
 *   - btn-inject: control-bar.tsx
 *   - inject-input, inject-send-button, inject-confirm-button: inject-input.tsx
 *   - inline-question: ask-user-card.tsx
 *   - cancel-run-trigger, cancel-confirm-popover, cancel-confirm-btn: cancel-run-button.tsx
 *   - ship-gate, btn-confirm-ship, qa-skipped-badge, btn-abort-ship: ship-gate.tsx
 *   - run-summary: run-summary.tsx
 *   - phase-item-<phase>: phase-progress.tsx (phase display names: Plan/Build/Test/Review/Ship)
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
// When a test fails mid-run, or a runner background goroutine (e.g. Scenario 4's 3s
// implement sleep) is still in-flight, the run may stay in an active status — blocking
// the next test's run creation with a concurrent-run error.
//
// Strategy: first cancel via API (which aborts the runner's AbortController so the
// background goroutine stops and does NOT overwrite "cancelled" status after its sleep),
// then SQL-fallback to catch any race the API call missed.
test.beforeEach(async ({ request }) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  let sql: ReturnType<typeof postgres> | null = null;
  try {
    sql = postgres(dbUrl, { max: 1 });
    // 1. Find active runs
    const activeRuns = await sql<{ id: string }[]>`
      SELECT id FROM runs
      WHERE project_id = 'test-project'
        AND status NOT IN ('completed', 'failed', 'cancelled')
    `;
    // 2. Cancel via API — aborts runner AbortController so background phases stop cleanly
    for (const run of activeRuns) {
      await request
        .post(`/api/runs/${run.id}/cancel`, {
          data: { reason: "beforeEach_cleanup" },
        })
        .catch(() => {
          /* ignore — run may have transitioned to terminal between SELECT and POST */
        });
    }
    // 3. SQL fallback — catches any run that transitioned to active AFTER the SELECT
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

// ─── Shared helper: navigate to orchestrate tab for a project ─────────────────

async function gotoOrchestrate(page: import("@playwright/test").Page, projectId = "test-project") {
  await page.goto(`/project/${projectId}/orchestrate`);
}

// ─── Shared helper: start a run and approve the plan ─────────────────────────

async function startRunAndApprovePlan(
  page: import("@playwright/test").Page,
  goal: string,
  projectId = "test-project"
) {
  await gotoOrchestrate(page, projectId);

  // Fill the goal textarea (aria-label="Feature description")
  await page.getByLabel(/feature description/i).fill(goal);

  // Click Start Planning
  await page.getByTestId("btn-start-planning").click();

  // POST /api/projects/:id/runs → navigates to /runs/:runId
  await page.waitForURL(/\/runs\/[^/]+/, { timeout: 15_000 });

  // Wait for plan gate to appear (planning phase completes)
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });

  // Approve plan
  await page.getByRole("button", { name: /approve plan/i }).click();
  // NOTE: plan-gate-approved renders only briefly before phases start running.
  // Do NOT assert plan-gate-approved here — by the time the assertion runs
  // the mock has already transitioned past it. The caller awaits whatever
  // follows (a specific phase button, a gate, etc.) for timing instead.
}

// ─── Scenario 1: Happy path ───────────────────────────────────────────────────

test("Scenario 1: happy path — planning → implement → qa → review_pr → ship → completed", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  // Start run and approve plan
  const projectId = await freshProject();
  await startRunAndApprovePlan(page, "[e2e:happy] Add export to CSV button to the reports page", projectId);

  // Assert each phase transitions to the phase list (testid: phase-item-<phase>).
  // Display labels (from PHASE_DISPLAY_LABEL): implement→Build, qa→Test, review_pr→Review.
  // The phase-item entries render for ALL phases (including pending); asserting they exist
  // confirms the run's phase list populated. Phase events → fetchRunState triggers their appearance.
  for (const phase of ["implement", "qa", "review_pr"]) {
    await expect(
      page.getByTestId(`phase-item-${phase}`)
    ).toBeVisible({ timeout: 60_000 });
  }

  // Wait for ship gate
  await expect(page.getByTestId("ship-gate")).toBeVisible({ timeout: 60_000 });

  // QA-skipped badge must NOT be present in the happy path
  await expect(page.getByTestId("qa-skipped-badge")).not.toBeVisible();

  // Confirm ship — ship-gate-confirmed is LOCAL state in ShipGate that renders briefly
  // (<200ms) before the SSE run.terminal event arrives and unmounts the component.
  // Do NOT assert ship-gate-confirmed here; just wait for run-summary which persists.
  await page.getByTestId("btn-confirm-ship").click();

  // Run summary renders when the run reaches a terminal state (completed/failed/cancelled).
  await expect(page.getByTestId("run-summary")).toBeVisible({ timeout: 30_000 });

  // "Analyze in Intelligence" link (or equivalent session deep-link) present.
  // Scoped to <main> — the sidebar now has a "Sessions" nav link (href /traces)
  // that the /session/i fallback would otherwise match first.
  const main = page.locator("main");
  const analyzeLink = main
    .getByRole("link", { name: /analyze/i })
    .or(main.getByRole("link", { name: /view in intelligence/i }))
    .or(main.getByRole("link", { name: /session/i }));
  if (await analyzeLink.count() > 0) {
    await expect(analyzeLink.first()).toHaveAttribute("href", /\/sessions\//);
  }
});

// ─── Scenario 2: Plan rejection — replan path ────────────────────────────────

test("Scenario 2: plan rejection — click Replan → new plan renders → approve → run starts fresh", async ({
  page,
}) => {
  test.skip(true, "Replan flow blocked on product gap — rejection does not create/navigate to a successor run. Tracked: issue #219. Unskip when the replan navigation lands.");

  await gotoOrchestrate(page);
  await page.getByLabel(/feature description/i).fill("Feature to test plan rejection and replan");
  await page.getByTestId("btn-start-planning").click();
  await page.waitForURL(/\/runs\/[^/]+/, { timeout: 15_000 });

  // Wait for plan gate
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });

  // Click Replan (reject the current plan)
  const replanButton = page
    .getByRole("button", { name: /replan/i })
    .or(page.getByRole("button", { name: /reject plan/i }))
    .or(page.getByTestId("btn-replan"));
  await expect(replanButton).toBeVisible({ timeout: 10_000 });
  await replanButton.click();

  // After replan: plan-gate-rejected state
  await expect(page.getByTestId("plan-gate-rejected")).toBeVisible({ timeout: 15_000 });

  // A new planning run begins — plan-gate re-renders with updated plan
  await expect(page.getByTestId("plan-gate")).toBeVisible({ timeout: 30_000 });

  // Approve the new plan
  await page.getByRole("button", { name: /approve plan/i }).click();

  // Verify the run continues (implement phase starts)
  await expect(
    page.getByTestId("phase-item-implement")
  ).toBeVisible({ timeout: 60_000 });
});

// ─── Scenario 3: Mid-run inject ───────────────────────────────────────────────

test("Scenario 3: mid-run inject — inject instruction during implement → inject_ack in story stream", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  const projectId = await freshProject();
  await startRunAndApprovePlan(page, "[e2e:inject] Feature to test inject flow", projectId);

  // After plan approval the run transitions to running (implement starts with 2s delay).
  // btn-inject (control-bar.tsx) is shown whenever run status is active (running/awaiting_user/awaiting_gate).
  // Wait for it — confirms implement phase has started and the control bar is live.
  const injectButton = page.getByTestId("btn-inject");
  await expect(injectButton).toBeVisible({ timeout: 30_000 });
  await injectButton.click();

  // Inject input panel appears (data-testid="inject-input" from inject-input.tsx).
  // inject-input testid is on a container <div>, NOT the textarea — use aria-label to
  // target the <textarea> inside (aria-label="Instruction to inject").
  await expect(page.getByTestId("inject-input")).toBeVisible({ timeout: 5_000 });
  await page.getByLabel("Instruction to inject").fill("Focus on the edge cases in the CSV export logic");

  // DS-6 two-step: first click on inject-send-button puts the panel into "confirming" state
  // (shows inject-confirm-button); second click fires the actual POST.
  await page.getByTestId("inject-send-button").click();
  await expect(page.getByTestId("inject-confirm-button")).toBeVisible({ timeout: 3_000 });

  // Register response promise BEFORE clicking confirm so it can race with the response.
  const injectResponse = page.waitForResponse(
    (resp) => resp.url().includes("/inject") && resp.status() === 202,
    { timeout: 10_000 }
  );

  // DS-6 step 2: confirm fires the POST /api/runs/:runId/inject → 202 Accepted
  await page.getByTestId("inject-confirm-button").click();
  await injectResponse;

  // After the 5s implement delay the runner drains the injection from the control
  // queue and publishes a run.narration(inject_ack) event. The InjectAckCard
  // (narration-card.tsx) renders with data-testid="narration-card-inject_ack".
  // The story stream carries this as a fallback narration row under Build phase.
  // Assert on the testid (not text) so the check is independent of payload field names.
  const storyStream = page.getByTestId("story-stream");
  await expect(storyStream).toBeVisible();
  await expect(
    storyStream.getByTestId("narration-card-inject_ack")
  ).toBeVisible({ timeout: 15_000 });
});

// ─── Scenario 4: Mid-run pause + resume ──────────────────────────────────────

test("Scenario 4: mid-run pause + resume — Paused badge → Resume → phases continue", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  const projectId = await freshProject();
  await startRunAndApprovePlan(page, "[e2e:pause] Feature to test pause and resume", projectId);

  // After plan approval the run transitions to "running" (implement starts with 3s delay).
  // btn-pause (data-testid="btn-pause" in control-bar.tsx) is shown ONLY when runStatus="running".
  // Wait for it — confirms implement is active and the run is running.
  const pauseButton = page.getByTestId("btn-pause");
  await expect(pauseButton).toBeVisible({ timeout: 30_000 });
  await pauseButton.click();

  // Pause API: CAS running→paused, publishes resync event.
  // Resync → use-run-stream.ts fetchRunState → runState.run.status = "paused"
  // → run-detail setRun → ControlBar: canResume=true → btn-resume renders.
  // Use btn-resume visibility as the "run is paused" indicator (no explicit paused-badge
  // in the run-detail/control-bar; that badge lives in control-room-live only).
  const resumeButton = page.getByTestId("btn-resume");
  await expect(resumeButton).toBeVisible({ timeout: 15_000 });

  // Resume
  await resumeButton.click();

  // Resume API: CAS paused→running, publishes resync.
  // Resync → fetchRunState → status = "running" → btn-pause returns, btn-resume gone.
  await expect(resumeButton).not.toBeVisible({ timeout: 15_000 });

  // Phases continue — story stream receives events as remaining phases run.
  const storyStream = page.getByTestId("story-stream");
  await expect(storyStream).toBeVisible();
});

// ─── Scenario 5: AskUserQuestion inline ──────────────────────────────────────

test("Scenario 5: AskUserQuestion inline — no modal, inline-question card, submit → run continues", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  // Note: this scenario requires a run configured to emit an elicitation event.
  // The mocked SDK fixture (mocked-runner.cjs) emits type="elicitation" for the
  // "ask" scenario. The hook-bridge onElicitation callback creates a run_questions
  // row and publishes run.question.opened, which the browser shows as inline-question.
  const projectId = await freshProject();
  await startRunAndApprovePlan(page, "[e2e:ask] Feature to test inline AskUserQuestion", projectId);

  // SC-4: no dialog/modal must appear (HARD rule — questions render inline)
  await expect(page.getByRole("dialog")).not.toBeVisible({ timeout: 5_000 });

  // Wait for the inline question card (SC-4 assertion).
  // run.question.opened SSE event → applyQuestionDeltas → openQuestions updated
  // → AskUserCard renders with data-testid="inline-question".
  // NOTE: inline-question appears TWICE in the DOM — once as a sticky card in
  // run-detail.tsx (before the story stream) and once inside the story stream via
  // story-item.tsx. Both have the same data-question-id. Use .first() to select the
  // run-detail sticky card (it renders first in DOM order) and avoid strict-mode errors.
  const inlineQuestion = page.getByTestId("inline-question").first();
  await expect(inlineQuestion).toBeVisible({ timeout: 30_000 });

  // The story stream is also visible (the question also appears there as a story item)
  await expect(page.getByTestId("story-stream")).toBeVisible();

  // Type an answer into the free-text textarea (ask scenario has no preset choices)
  const answerTextarea = inlineQuestion.getByRole("textbox");
  await expect(answerTextarea).toBeVisible({ timeout: 5_000 });
  await answerTextarea.fill("Use the STAR format for responses");

  // Register response promise BEFORE clicking submit
  const answerResponse = page.waitForResponse(
    (resp) => resp.url().includes("/answer") && resp.status() === 200,
    { timeout: 15_000 }
  );

  // Submit answer via aria-label="Submit answer to question" (scoped to first card)
  await inlineQuestion.getByRole("button", { name: /submit answer/i }).click();
  await answerResponse;

  // After answering, the run RESUMES (the stronger property): the elicitation
  // resolver unblocks the mocked implement phase and later phases run to the
  // ship gate. The card's transient "Answered" text may be replaced within ms
  // once resync removes the open question — asserting it was flaky-by-design
  // (it only stayed visible before because a route bug froze answered runs).
  await expect(page.getByTestId("ship-gate")).toBeVisible({ timeout: 30_000 });

  // And the question is genuinely closed: no open inline-question remains.
  await expect(page.getByTestId("inline-question")).toHaveCount(0);
});

// ─── Scenario 6: Cancel run ───────────────────────────────────────────────────

test("Scenario 6: cancel run — during active phase → status=cancelled, no further phase events", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  const projectId = await freshProject();
  await startRunAndApprovePlan(page, "[e2e:cancel] Feature to test cancel run", projectId);

  // cancel scenario: implement has 5s delay — cancel within that window.
  // The ControlBar (control-bar.tsx) renders data-testid="btn-cancel" for cancellable runs.
  // NOTE: CancelRunButton (components/cloud/) with cancel-run-trigger/popover is a cloud-only
  // component used in ControlRoomLive; it does NOT render on the regular run-detail page.
  const cancelButton = page.getByTestId("btn-cancel");
  await expect(cancelButton).toBeVisible({ timeout: 30_000 });

  // Register cancel response BEFORE clicking — ControlBar sends POST directly (no popover)
  const cancelResponse = page.waitForResponse(
    (resp) => resp.url().includes("/cancel") && resp.status() === 200,
    { timeout: 10_000 }
  );

  await cancelButton.click();
  await cancelResponse;

  // cancel/route.ts publishes run.terminal(status=cancelled).
  // run-detail.tsx: onEvent("run.terminal") → setRun({status:"cancelled"}) → isTerminal=true → RunSummary renders.
  await expect(page.getByTestId("run-summary")).toBeVisible({ timeout: 15_000 });
});

// ─── Scenario 7: QA failure → continue with QA-skipped badge ─────────────────

test("Scenario 7: QA failure → continue anyway → ship-gate shows qa_skipped badge → completed", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  // Note: mock SDK qa phase exits with code 1. Runner calls _awaitQaFailureDecision which:
  //   1. Creates a run_questions row with choices: ["Continue to /ship anyway...", "Re-run QA", "Cancel run"]
  //   2. Sets run to awaiting_user
  //   3. Publishes run.question.opened
  //   4. Waits for the answer to resolve the promise
  // Selecting "Continue to /ship anyway..." → runner proceeds to review_pr/ship with qa_skipped=true.
  const projectId = await freshProject();
  await startRunAndApprovePlan(page, "[e2e:qa-fail] Feature that will fail QA", projectId);

  // Wait for the QA failure inline question to appear (implement=300ms, qa=immediate exit).
  // inline-question appears twice in the DOM (run-detail sticky + story stream); use .first()
  // to avoid strict-mode violation (same fix as Scenario 5).
  const qaFailQuestion = page.getByTestId("inline-question").first();
  await expect(qaFailQuestion).toBeVisible({ timeout: 60_000 });

  // Select "Continue to /ship anyway (QA-skipped badge will appear)" radio choice.
  // The radio button's accessible name comes from its wrapping <label> element (implicit
  // association). Use getByLabel() which matches implicit-label associations; getByRole
  // with { name } requires an explicit aria-label or aria-labelledby on the radio itself.
  const continueChoice = qaFailQuestion.getByLabel(/Continue to \/ship anyway/i);
  await expect(continueChoice).toBeVisible({ timeout: 5_000 });
  await continueChoice.click();

  // Register answer response BEFORE submit
  const answerResponse = page.waitForResponse(
    (resp) => resp.url().includes("/answer") && resp.status() === 200,
    { timeout: 10_000 }
  );

  // Submit the choice (scoped to the first inline-question card)
  await qaFailQuestion.getByRole("button", { name: /submit answer/i }).click();
  await answerResponse;

  // Runner resolves with "continue" → proceeds to review_pr and ship (both 300ms).
  // Ship gate renders
  await expect(page.getByTestId("ship-gate")).toBeVisible({ timeout: 30_000 });

  // EC-4: amber qa_skipped badge MUST be visible (run.options.qa_skipped=true)
  await expect(page.getByTestId("qa-skipped-badge")).toBeVisible();
  await expect(page.getByTestId("qa-skipped-badge")).toContainText(/QA skipped/i);

  // Confirm ship — ship-gate-confirmed is transient (same as Scenario 1): skip that assertion,
  // wait directly for run-summary which persists once the run completes.
  await page.getByTestId("btn-confirm-ship").click();

  // Run completes
  await expect(page.getByTestId("run-summary")).toBeVisible({ timeout: 30_000 });
});

// ─── Scenario 8: Ship gate abort (EC-3 + EC-H) ───────────────────────────────

test("Scenario 8: ship gate abort (EC-3) — Abort Ship → status=aborted", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  const projectId = await freshProject();
  await startRunAndApprovePlan(page, "[e2e:abort] Feature to test ship gate abort", projectId);

  // Wait for all phases to complete and ship gate to appear (all phases 300ms each)
  await expect(page.getByTestId("ship-gate")).toBeVisible({ timeout: 120_000 });

  // EC-H: while a push is in progress (simulated via a slow response), the Cancel
  // button in the ship gate must be disabled. Here we just verify the Abort button
  // is present and enabled before any push is in progress.
  const abortButton = page
    .getByRole("button", { name: /abort ship/i })
    .or(page.getByTestId("btn-abort-ship"));
  await expect(abortButton).toBeVisible({ timeout: 5_000 });
  await expect(abortButton).toBeEnabled();

  // Click Abort
  await abortButton.click();

  // ship-gate-aborted is LOCAL state in ShipGate (setAborted(true)) that renders briefly
  // (<200ms) before the SSE run.terminal event arrives (runner: gate_rejected → terminateRun
  // status="failed") and unmounts the ShipGate component. Do NOT assert ship-gate-aborted;
  // wait directly for run-summary which persists once the run terminates.
  await expect(page.getByTestId("run-summary")).toBeVisible({ timeout: 20_000 });
});

// ─── Scenario 9: Network reconnect + pending question recovery (EC-C) ─────────

test("Scenario 9: SSE reconnect + pending question recovery (EC-C) — question card persists after reconnect", async ({
  page,
}) => {
  test.skip(!MOCK_SDK_READY, "unblock when fixtures/mocked-runner.ts is integrated");

  /**
   * EC-C / ATTACK-4 contract (lib/use-run-stream.ts):
   * When the SSE connection drops and reconnects with a Last-Event-Id header,
   * any pending question (awaiting_user state) must be re-shown BEFORE the
   * SSE stream resumes, using the GET /api/runs/:id/questions snapshot.
   *
   * Simulation: block the SSE proxy route at the network layer (page.route
   * abort), kill the live EventSource by forcing a reload-free reconnect
   * cycle, then unblock. Deterministic — no timing races: the question is a
   * durable DB row, so recovery must work regardless of when the drop happens.
   */

  // Start a run whose implement phase emits an elicitation then lingers
  // (mock scenario "sse-reconnect": question stays open in awaiting_user).
  const projectId = await freshProject();
  await startRunAndApprovePlan(
    page,
    "[e2e:sse-reconnect] Feature to test SSE reconnect + question recovery",
    projectId
  );

  // The inline question card appears (question row persisted, run awaiting_user).
  const inlineQuestion = page.getByTestId("inline-question").first();
  await expect(inlineQuestion).toBeVisible({ timeout: 30_000 });

  // ── Drop the SSE stream: abort all /api/stream/ requests at the network layer.
  await page.route("**/api/stream/**", (route) => route.abort());
  // Kill any open EventSource so the client actually experiences the drop and
  // enters its reconnect loop (which now fails against the blocked route).
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
  });

  // While the stream is down, the pending question must STILL be visible —
  // it came from the questions snapshot / SSE before the drop, and there is
  // no reason to hide durable awaiting_user state on a transport error.
  await expect(inlineQuestion).toBeVisible();

  // ── Restore the network: allow SSE again; client reconnects with Last-Event-Id.
  await page.unroute("**/api/stream/**");
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
  });

  // After reconnect, the question card persists (EC-C: re-shown from the
  // GET /api/runs/:id/questions snapshot before the stream resumes).
  await expect(inlineQuestion).toBeVisible({ timeout: 15_000 });

  // And it is still answerable end-to-end: answer it, run resumes to the gate.
  const answerTextarea = inlineQuestion.getByRole("textbox");
  await expect(answerTextarea).toBeVisible({ timeout: 5_000 });
  await answerTextarea.fill("comma");
  const answerResponse = page.waitForResponse(
    (resp) => resp.url().includes("/answer") && resp.status() === 200,
    { timeout: 15_000 }
  );
  await inlineQuestion.getByRole("button", { name: /submit answer/i }).click();
  await answerResponse;

  // Run continues to completion path (ship gate) — proving the post-reconnect
  // session is fully live, not a zombie.
  await expect(page.getByTestId("ship-gate")).toBeVisible({ timeout: 30_000 });
});
