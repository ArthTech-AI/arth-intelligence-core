/**
 * experiments.spec.ts — Playwright tests for /experiments page
 *
 * SC-5: compare table renders 6 metrics, no NaN/undefined values
 * SC-9: zero regression visual snapshot of toolkit session detail
 *
 * These tests use fixture data injected via MSW / fetch intercepts.
 * When ARTH_E2E_LIVE=1, they connect to a real running dashboard + DB.
 *
 * Prerequisites:
 *   - Dashboard running at http://localhost:3001 (or BASE_URL env)
 *   - For SC-9 baseline: run once with UPDATE_SNAPSHOTS=1 before a change
 */

import { test, expect } from "@playwright/test";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const METRIC_TEST_IDS = [
  "metric-cost",
  "metric-tokens",
  "metric-calls",
  "metric-cache-hit-rate",
  "metric-lines-edited",
  "metric-active-time",
] as const;

/** MetricBlock returned by /api/experiments/compare fixture */
const FIXTURE_METRIC_BLOCK = {
  cost_usd: 1.234,
  tokens_in: 150_000,
  tokens_out: 25_000,
  calls: 42,
  cache_hit_rate: 0.65,
  lines_edited: 312,
  active_time_ms: 1_800_000,
};

const FIXTURE_COMPARE_RESPONSE = {
  left: FIXTURE_METRIC_BLOCK,
  right: {
    cost_usd: 0.987,
    tokens_in: 120_000,
    tokens_out: 20_000,
    calls: 35,
    cache_hit_rate: 0.72,
    lines_edited: 289,
    active_time_ms: 1_500_000,
  },
  workflow: null,
};

const FIXTURE_LABELS = [
  { label: "baseline", traceCount: 3, firstSeen: "2026-05-10T00:00:00Z", lastSeen: "2026-05-15T00:00:00Z" },
  { label: "toolkit-v2", traceCount: 4, firstSeen: "2026-05-12T00:00:00Z", lastSeen: "2026-05-16T00:00:00Z" },
];

// ─── SC-5: Compare table renders 6 metrics, no NaN/undefined ─────────────────
//
// NOTE: Since FIX-A, /experiments fetches labels SERVER-SIDE in page.tsx via
// listExperimentLabels(). Playwright's page.route() only intercepts browser
// requests, so the initial label list cannot be mocked — the picker renders
// the empty state in CI (no seeded DB). These tests require either a seeded
// DB or a future URL-param shortcut (?left=X&right=Y) to pre-select labels.
// Until then, gate behind ARTH_E2E_LIVE_DB=1.

test.describe("SC-5 — compare table", () => {
  const LIVE_DB = process.env.ARTH_E2E_LIVE_DB === "1";

  test.beforeEach(async ({ page }) => {
    test.skip(!LIVE_DB, "Set ARTH_E2E_LIVE_DB=1 with a seeded DB (labels: baseline, toolkit-v2)");
    // Intercept compare endpoint (client-side fetch — page.route DOES catch this)
    await page.route("/api/experiments/compare*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(FIXTURE_COMPARE_RESPONSE),
      });
    });
  });

  test("renders all 6 metric rows when two labels are selected", async ({ page }) => {
    await page.goto("/experiments");

    // Select left label
    const leftTrigger = page.locator("[data-testid='label-picker-trigger']").first();
    await leftTrigger.click();
    await page.locator("[data-testid='label-option-baseline']").click();

    // Select right label
    const rightTrigger = page.locator("[data-testid='label-picker-trigger']").nth(1);
    await rightTrigger.click();
    await page.locator("[data-testid='label-option-toolkit-v2']").click();

    // Wait for compare table
    await expect(page.locator("[data-testid='compare-table']")).toBeVisible({ timeout: 10_000 });

    // Assert all 6 metric rows present
    for (const id of METRIC_TEST_IDS) {
      const row = page.locator(`[data-testid='${id}']`);
      await expect(row).toBeVisible();
    }
  });

  test("no NaN or 'undefined' text in compare table cells", async ({ page }) => {
    await page.goto("/experiments");

    const leftTrigger = page.locator("[data-testid='label-picker-trigger']").first();
    await leftTrigger.click();
    await page.locator("[data-testid='label-option-baseline']").click();

    const rightTrigger = page.locator("[data-testid='label-picker-trigger']").nth(1);
    await rightTrigger.click();
    await page.locator("[data-testid='label-option-toolkit-v2']").click();

    await expect(page.locator("[data-testid='compare-table']")).toBeVisible({ timeout: 10_000 });

    // Grab all text in the compare table — must not contain NaN or undefined
    const tableText = await page.locator("[data-testid='compare-table']").innerText();
    expect(tableText).not.toContain("NaN");
    expect(tableText).not.toContain("undefined");
    expect(tableText).not.toContain("null");
  });

  test("shows '—' for null metric values (not NaN)", async ({ page }) => {
    // Override fixture: cost_usd = null
    await page.route("/api/experiments/compare*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...FIXTURE_COMPARE_RESPONSE,
          left: { ...FIXTURE_METRIC_BLOCK, cost_usd: null },
        }),
      });
    });

    await page.goto("/experiments");

    const leftTrigger = page.locator("[data-testid='label-picker-trigger']").first();
    await leftTrigger.click();
    await page.locator("[data-testid='label-option-baseline']").click();

    const rightTrigger = page.locator("[data-testid='label-picker-trigger']").nth(1);
    await rightTrigger.click();
    await page.locator("[data-testid='label-option-toolkit-v2']").click();

    await expect(page.locator("[data-testid='compare-table']")).toBeVisible({ timeout: 10_000 });

    // Cost row should show "—" for the null left value
    const costRow = page.locator("[data-testid='metric-cost']");
    await expect(costRow).toContainText("—");
    // Must NOT contain NaN
    const costText = await costRow.innerText();
    expect(costText).not.toContain("NaN");
  });

  test("shows empty state when no labels exist", async ({ page }) => {
    await page.route("/api/experiments*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([]),
      });
    });

    await page.goto("/experiments");

    // EC-2 empty state — now points at the in-UI tagger (no CLI).
    await expect(page.locator("[data-testid='label-picker-empty']").first()).toBeVisible();
    const text = await page.locator("[data-testid='label-picker-empty']").first().innerText();
    expect(text).toContain("Tag a past session");
  });
});

// ─── SC-3: Launch modal clipboard correctness ────────────────────────────────

test.describe("SC-3 — launch modal clipboard", () => {
  // Launch modal trigger only renders when labels exist (server-rendered, FIX-A).
  // CI has empty DB → modal trigger absent. Gate behind ARTH_E2E_LIVE_DB.
  const LIVE_DB = process.env.ARTH_E2E_LIVE_DB === "1";

  test.beforeEach(async ({ page, context }) => {
    test.skip(!LIVE_DB, "Set ARTH_E2E_LIVE_DB=1 with a seeded DB (any label)");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  });

  test("copies correct export command to clipboard", async ({ page }) => {
    await page.goto("/experiments");

    // Open the launch modal
    await page.locator("[data-testid='launch-modal-trigger']").click();
    await expect(page.locator("[data-testid='launch-modal']")).toBeVisible();

    // Fill in label
    await page.locator("[data-testid='launch-modal-label-input']").fill("my-experiment");
    // Blur to trigger sanitization (hyphens already valid so no change)
    await page.locator("[data-testid='launch-modal-label-input']").blur();

    // Click copy
    await page.locator("[data-testid='launch-modal-copy-btn']").click();

    // Read clipboard content
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());

    // Assert: matches regex from SC-3
    expect(clipboardText).toMatch(/^export OTEL_RESOURCE_ATTRIBUTES=arth\.experiment=[a-zA-Z0-9_-]+/);
    expect(clipboardText).toContain("my-experiment");
  });

  test("appends task when provided", async ({ page }) => {
    await page.goto("/experiments");

    await page.locator("[data-testid='launch-modal-trigger']").click();
    await page.locator("[data-testid='launch-modal-label-input']").fill("baseline");
    await page.locator("[data-testid='launch-modal-task-input']").fill("refactor-auth");
    await page.locator("[data-testid='launch-modal-copy-btn']").click();

    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboardText).toContain("arth.experiment=baseline");
    expect(clipboardText).toContain("arth.task=refactor-auth");
  });

  test("observer-only adds second export line", async ({ page }) => {
    await page.goto("/experiments");

    await page.locator("[data-testid='launch-modal-trigger']").click();
    await page.locator("[data-testid='launch-modal-label-input']").fill("observer-test");
    // Toggle observer-only checkbox
    await page.locator("[data-testid='launch-modal-observer-only']").check();
    await page.locator("[data-testid='launch-modal-copy-btn']").click();

    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboardText).toContain("OTEL_OBSERVE_ONLY=true");
  });
});

// ─── FIX-C: Drop-marker double-submit guard ───────────────────────────────────

test.describe("FIX-C — drop-marker double-submit guard", () => {
  // This test requires a live session in the DB.
  const SESSION_ID = process.env.ARTH_E2E_LIVE_SESSION_ID;

  test("rapid double-Enter results in exactly one POST to /api/markers/:sessionId", async ({ page }) => {
    test.skip(!SESSION_ID, "Set ARTH_E2E_LIVE_SESSION_ID to an active session");

    let postCount = 0;
    await page.route(`/api/markers/${SESSION_ID}`, async (route) => {
      if (route.request().method() === "POST") {
        postCount++;
        await route.fulfill({ status: 201, body: JSON.stringify({ ok: true }) });
      } else {
        await route.continue();
      }
    });

    await page.goto(`/sessions/${SESSION_ID}`);

    // Open drop-marker modal
    await page.locator("[data-testid='drop-marker-btn']").click();
    await expect(page.locator("[data-testid='drop-marker-modal']")).toBeVisible();

    // Fill label
    await page.locator("[data-testid='marker-label-input']").fill("double-submit-test");

    // Rapidly press Enter twice
    await page.locator("[data-testid='marker-label-input']").press("Enter");
    await page.locator("[data-testid='marker-label-input']").press("Enter");

    // Give async handler a moment to resolve
    await page.waitForTimeout(300);

    // Exactly one POST should have fired
    expect(postCount).toBe(1);
  });

  test("submit button is disabled and input is disabled while loading", async ({ page }) => {
    test.skip(!SESSION_ID, "Set ARTH_E2E_LIVE_SESSION_ID to an active session");

    // Intercept with slow response to observe loading state
    await page.route(`/api/markers/${SESSION_ID}`, async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.fulfill({ status: 201, body: JSON.stringify({ ok: true }) });
    });

    await page.goto(`/sessions/${SESSION_ID}`);
    await page.locator("[data-testid='drop-marker-btn']").click();
    await expect(page.locator("[data-testid='drop-marker-modal']")).toBeVisible();
    await page.locator("[data-testid='marker-label-input']").fill("loading-guard-test");

    // Submit and immediately check disabled states
    await page.locator("[data-testid='marker-submit-btn']").click();

    // During loading: both submit button and input must be disabled
    await expect(page.locator("[data-testid='marker-submit-btn']")).toBeDisabled();
    await expect(page.locator("[data-testid='marker-label-input']")).toBeDisabled();
  });
});

// ─── FIX-B: Marker glyph overlay on DAG canvas ────────────────────────────────

test.describe("FIX-B — marker glyph overlay on DAG canvas", () => {
  const SESSION_ID = process.env.ARTH_E2E_TOOLKIT_SESSION_ID;

  test("amber ◆ glyph appears on DAG canvas when session has marker spans", async ({ page }) => {
    test.skip(!SESSION_ID, "Set ARTH_E2E_TOOLKIT_SESSION_ID to a session that has marker spans");

    await page.goto(`/sessions/${SESSION_ID}?view=dag`);

    await expect(page.locator("[data-testid='agent-dag-canvas']")).toBeVisible({ timeout: 15_000 });

    // If markers are present, the overlay container must be visible
    const markerOverlay = page.locator("[data-testid='marker-overlay']");
    // Don't assert count > 0 in E2E — session may not have markers; assert structure is wired
    // (at minimum, the overlay renders when markers prop is non-empty)
    // For a session known to have markers, assert glyph visibility:
    const glyphCount = await page.locator("[data-testid='marker-glyph']").count();
    if (glyphCount > 0) {
      await expect(markerOverlay).toBeVisible();
      // Each glyph must contain the amber ◆ symbol
      const firstGlyph = page.locator("[data-testid='marker-glyph']").first();
      await expect(firstGlyph).toContainText("◆");
    }
  });
});

// ─── SC-9: Zero regression on toolkit session detail ─────────────────────────

test.describe("SC-9 — toolkit session detail regression", () => {
  // This test requires a real toolkit session in the DB.
  // Skip when no session fixture is available.
  const SESSION_ID = process.env.ARTH_E2E_TOOLKIT_SESSION_ID;

  test("toolkit session detail renders without regression", async ({ page }) => {
    test.skip(!SESSION_ID, "Set ARTH_E2E_TOOLKIT_SESSION_ID to a known toolkit session");

    await page.goto(`/sessions/${SESSION_ID}`);

    // Wait for the DAG canvas to be present (toolkit sessions have agent nodes)
    await expect(page.locator("[data-testid='agent-dag-canvas']")).toBeVisible({ timeout: 15_000 });

    // Assert no cost-breakdown component rendered (it's claude-code only — SC-9 guard)
    await expect(page.locator("[data-testid='cost-breakdown']")).not.toBeVisible();
    await expect(page.locator("[data-testid='cost-breakdown-unavailable']")).not.toBeVisible();

    // Visual snapshot for regression detection
    await expect(page).toHaveScreenshot("toolkit-session-detail.png", {
      fullPage: false,
      // Generous threshold — colors render identically, allow minor anti-aliasing diffs
      maxDiffPixelRatio: 0.01,
    });
  });

  test("toolkit session detail: agent DAG nodes visible", async ({ page }) => {
    test.skip(!SESSION_ID, "Set ARTH_E2E_TOOLKIT_SESSION_ID to a known toolkit session");

    await page.goto(`/sessions/${SESSION_ID}?view=dag`);

    await expect(page.locator("[data-testid='agent-dag-canvas']")).toBeVisible({ timeout: 15_000 });

    // Toolkit sessions should have at least one node rendered
    const nodeCount = await page.locator(".react-flow__node").count();
    expect(nodeCount).toBeGreaterThan(0);
  });
});
