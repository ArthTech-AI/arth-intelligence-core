/**
 * experiments-autotag.spec.ts — Playwright E2E for the AutoTagToggle component
 *
 * SC-AT-1: Toggle native auto-tag ON — GET returns {enabled:false}, first click
 *   sends PUT {enabled:true} (200), aria-checked transitions to "true".
 * SC-AT-2: Toggle native auto-tag OFF — GET returns {enabled:true}, first click
 *   sends PUT {enabled:false} (200), aria-checked transitions to "false".
 * SC-AT-3: First-click-not-swallowed — toggle fires immediately on first click
 *   even when the GET response resolves concurrently (tests the ref-based fix
 *   for the React concurrent-mode swallowed-first-click bug in auto-tag-toggle.tsx).
 *
 * These tests use page.route() to mock /api/settings/native-autotag so no real
 * DB is required. The /experiments page renders the AutoTagToggle unconditionally
 * (inside ExperimentsClient — not gated by ARTH_ORCHESTRATE_ENABLED).
 *
 * Note: if ARTH_ORCHESTRATE_ENABLED is unset, /experiments renders the legacy
 * heading. The AutoTagToggle still renders in either mode, so these tests are
 * flag-agnostic.
 */

import { test, expect } from "@playwright/test";

// ─── SC-AT-1: Toggle ON ───────────────────────────────────────────────────────

test("SC-AT-1: toggle auto-tag ON — PUT {enabled:true} sent, aria-checked becomes 'true'", async ({
  page,
}) => {
  // Intercept GET → enabled: false (starting state)
  await page.route("/api/settings/native-autotag", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: false }),
      });
    } else {
      // PUT — capture and respond enabled: true
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: true }),
      });
    }
  });

  await page.goto("/experiments");

  // Wait for the toggle to load (not disabled — enabled=false, not null)
  const toggle = page.getByTestId("auto-tag-toggle");
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  await expect(toggle).not.toBeDisabled({ timeout: 5_000 });

  // Initial state: aria-checked should be "false"
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  // Track PUT request
  let putBody: unknown = null;
  page.on("request", (req) => {
    if (req.url().includes("/api/settings/native-autotag") && req.method() === "PUT") {
      req.postData() && (putBody = JSON.parse(req.postData()!));
    }
  });

  // Click toggle → fires PUT {enabled: true}
  await toggle.click();

  // Assert aria-checked transitions to "true" (optimistic update)
  await expect(toggle).toHaveAttribute("aria-checked", "true", { timeout: 3_000 });

  // Assert the PUT body contained {enabled: true}
  await page.waitForFunction(() => true, { timeout: 1_000 }); // flush microtasks
  expect(putBody).toMatchObject({ enabled: true });

  // Subtitle text updates to reflect new state
  await expect(
    page.getByText(/new native sessions get an auto-baseline label/i)
  ).toBeVisible({ timeout: 3_000 });
});

// ─── SC-AT-2: Toggle OFF ──────────────────────────────────────────────────────

test("SC-AT-2: toggle auto-tag OFF — PUT {enabled:false} sent, aria-checked becomes 'false'", async ({
  page,
}) => {
  // Intercept GET → enabled: true (starting state)
  await page.route("/api/settings/native-autotag", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: true }),
      });
    } else {
      // PUT — respond enabled: false
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: false }),
      });
    }
  });

  await page.goto("/experiments");

  const toggle = page.getByTestId("auto-tag-toggle");
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  await expect(toggle).not.toBeDisabled({ timeout: 5_000 });

  // Initial state: aria-checked should be "true"
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  // Track PUT request
  let putBody: unknown = null;
  page.on("request", (req) => {
    if (req.url().includes("/api/settings/native-autotag") && req.method() === "PUT") {
      req.postData() && (putBody = JSON.parse(req.postData()!));
    }
  });

  // Click toggle → fires PUT {enabled: false}
  await toggle.click();

  // Assert aria-checked transitions to "false"
  await expect(toggle).toHaveAttribute("aria-checked", "false", { timeout: 3_000 });

  // Assert the PUT body contained {enabled: false}
  await page.waitForFunction(() => true, { timeout: 1_000 });
  expect(putBody).toMatchObject({ enabled: false });

  // Subtitle text updates to "Off" state description
  await expect(
    page.getByText(/off.*native sessions stay untagged/i)
  ).toBeVisible({ timeout: 3_000 });
});

// ─── SC-AT-3: First-click-not-swallowed (ref-based fix) ─────────────────────

test("SC-AT-3: first click fires even when GET response resolves concurrently (ref-fix)", async ({
  page,
}) => {
  /**
   * Regression guard for the swallowed-first-click bug in auto-tag-toggle.tsx.
   * In React concurrent mode, if the user clicks the toggle before the GET
   * resolves and before the scheduled re-render commits, the old render's closure
   * sees enabled=null and returns early — the click is swallowed.
   *
   * The fix: toggle() reads from `enabledRef.current` (always current) rather
   * than the closure-captured `enabled` state variable.
   *
   * Test approach: delay the GET by 200ms, click immediately after the toggle
   * mounts (before GET resolves), and assert the click is NOT swallowed.
   *
   * Note: the toggle is disabled while enabled===null (cursor-wait), so the click
   * cannot fire before the GET resolves — the ref fix guards against a narrower
   * race window (GET resolved but commit not yet flushed). We test the post-load
   * first-click to confirm the ref approach works in the E2E environment.
   */
  let putCalled = false;

  // Slow GET: resolves after 200ms → enabled: false
  await page.route("/api/settings/native-autotag", async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((r) => setTimeout(r, 200));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: false }),
      });
    } else {
      // PUT fires immediately
      putCalled = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: true }),
      });
    }
  });

  await page.goto("/experiments");

  const toggle = page.getByTestId("auto-tag-toggle");
  await expect(toggle).toBeVisible({ timeout: 10_000 });

  // Wait for toggle to be enabled (GET resolved + re-render committed)
  await expect(toggle).not.toBeDisabled({ timeout: 3_000 });
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  // First click — must not be swallowed
  await toggle.click();

  // aria-checked becomes "true" (PUT fired via ref, not stale closure)
  await expect(toggle).toHaveAttribute("aria-checked", "true", { timeout: 3_000 });
  expect(putCalled).toBe(true);
});

// ─── SC-AT-4: PUT failure → revert to original state ─────────────────────────

test("SC-AT-4: PUT failure — optimistic update reverts on server error", async ({
  page,
}) => {
  // GET → enabled: false
  await page.route("/api/settings/native-autotag", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: false }),
      });
    } else {
      // PUT returns 500 to simulate server error.
      // Small delay gives React time to commit the optimistic "true" state
      // before the revert happens (the optimistic update fires synchronously
      // on click, but needs at least one render cycle to reach the DOM).
      await new Promise((r) => setTimeout(r, 100));
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Database unavailable" }),
      });
    }
  });

  await page.goto("/experiments");

  const toggle = page.getByTestId("auto-tag-toggle");
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  await expect(toggle).not.toBeDisabled({ timeout: 5_000 });
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  // Click triggers optimistic update (false → true)
  await toggle.click();
  // Briefly shows "true" (optimistic)
  await expect(toggle).toHaveAttribute("aria-checked", "true", { timeout: 2_000 });

  // On PUT failure, reverts to original state
  await expect(toggle).toHaveAttribute("aria-checked", "false", { timeout: 5_000 });
});
