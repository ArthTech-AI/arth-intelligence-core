/**
 * flag-invariant.spec.ts — FLAG-INVARIANT regression suite @invariant
 *
 * Hard rule (HARD INVARIANT from .claude/knowledge/shared/patterns.md):
 * With ARTH_ORCHESTRATE_ENABLED unset/false, the dashboard MUST render the
 * legacy surface with ZERO orchestrate/cloud/knowledge leakage:
 *   - No "New Run" button in the sidebar
 *   - No Runs or Knowledge sidebar nav entries
 *   - /runs, /runs/new, /cloud/new → 404
 *   - /knowledge → "part of Orchestrator" placeholder (NOT knowledge content)
 *   - Hub page (/) → legacy "Hub" heading (not "Arth Intelligence")
 *   - /experiments → legacy inline heading (NOT LensHeader / Observability group)
 *
 * The "flag-on" tests prove the suite discriminates: if they fail, the spec
 * is broken; if the flag-off tests fail, there is a real invariant regression.
 *
 * Run via:
 *   pnpm -C packages/dashboard test:e2e:invariant
 *   npx playwright test flag-invariant --config playwright.flag-invariant.config.ts --project=flag-off
 *   npx playwright test flag-invariant --config playwright.flag-invariant.config.ts --project=flag-on
 *
 * Config: playwright.flag-invariant.config.ts
 *   flag-off  → port 3016, ARTH_ORCHESTRATE_ENABLED unset
 *   flag-on   → port 3017, ARTH_ORCHESTRATE_ENABLED=1
 *
 * Note: when this file is picked up by the default playwright.config.ts
 * (project name "chromium"), every test calls test.skip() and exits gracefully.
 */

import { test, expect } from "@playwright/test";

// ─── FLAG-OFF — legacy surface, zero orchestrate leakage ─────────────────────

test.describe("flag-off @invariant", () => {
  // /experiments uses a try-catch around its DB query → renders even with no DB.
  // We use it as the landing page for sidebar assertions so these checks are
  // DB-independent (layout.tsx skips all DB queries when flag is off).

  test("sidebar has no New Run button", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    await page.goto("/experiments");
    await expect(page.locator('[data-testid="sidebar-new-run"]')).not.toBeVisible();
  });

  test("sidebar has no Runs nav entry", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    await page.goto("/experiments");
    // Flag-off nav: only Hub + Experiments; Runs must not appear
    const nav = page.locator("aside nav");
    await expect(nav.getByRole("link", { name: "Runs", exact: true })).not.toBeVisible();
  });

  test("sidebar has no Knowledge nav entry", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    await page.goto("/experiments");
    const nav = page.locator("aside nav");
    await expect(nav.getByRole("link", { name: "Knowledge", exact: true })).not.toBeVisible();
  });

  test("sidebar retains legacy Hub and Experiments nav entries", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    // Confirms the default surface is intact — both legacy items must be present
    await page.goto("/experiments");
    const nav = page.locator("aside nav");
    await expect(nav.getByRole("link", { name: "Hub", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Experiments", exact: true })).toBeVisible();
  });

  test("/ renders the legacy Hub heading (not the aggregated home)", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    const response = await page.goto("/");
    // If the DB is unavailable the Hub page may 500; skip content assertion in
    // that case. The sidebar guard tests above still cover flag leakage.
    if (response?.status() !== 200) return;
    await expect(page.getByRole("heading", { name: "Hub", level: 1 })).toBeVisible();
    // Flag-on aggregated home uses "Arth Intelligence" heading — must not appear
    await expect(
      page.getByRole("heading", { name: "Arth Intelligence", level: 1 })
    ).not.toBeVisible();
  });

  test("/experiments renders the legacy inline heading, not LensHeader", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    await page.goto("/experiments");
    // Flag-off: plain <h1>Experiments</h1>
    await expect(page.getByRole("heading", { name: "Experiments", level: 1 })).toBeVisible();
    // LensHeader (flag-on) renders an "Observability" group label above the title.
    // In flag-off mode neither the page content nor the sidebar has "Observability".
    await expect(page.getByText("Observability", { exact: true })).not.toBeVisible();
  });

  test("/runs returns 404", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    const response = await page.goto("/runs");
    // orchestrateUiEnabled() === false → runs/page.tsx calls notFound()
    expect(response?.status()).toBe(404);
  });

  test("/runs/new returns 404", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    const response = await page.goto("/runs/new");
    // orchestrateUiEnabled() === false → runs/new/page.tsx calls notFound()
    expect(response?.status()).toBe(404);
  });

  test("/cloud/new returns 404", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    const response = await page.goto("/cloud/new");
    // cloudFeatureEnabled() requires orchestrateUiEnabled() && cloudRunsEnabled()
    // → with flag off, /cloud/new calls notFound()
    expect(response?.status()).toBe(404);
  });

  test("/knowledge renders the experimental placeholder, not knowledge content", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-off", "@invariant: flag-off project only");
    await page.goto("/knowledge");
    // Flag-off renders: "The Knowledge lens is part of the Orchestrator (experimental)."
    await expect(
      page.getByText(/Knowledge lens is part of the Orchestrator/i)
    ).toBeVisible();
    // Must NOT show knowledge project cards (would indicate flag leakage)
    await expect(page.locator("[data-testid='knowledge-project-card']")).not.toBeVisible();
  });
});

// ─── FLAG-ON — orchestrate surface present ────────────────────────────────────
//
// These tests prove the suite discriminates. If they fail, the test or config is
// broken. If only flag-off tests fail, there is a real invariant violation.

test.describe("flag-on @invariant", () => {
  test("sidebar shows New Run button when flag is on", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-on", "@invariant: flag-on project only");
    // /experiments is DB-resilient; fall back to it if / 500s (no DB locally)
    const homeResponse = await page.goto("/");
    if (homeResponse?.status() !== 200) {
      await page.goto("/experiments");
    }
    await expect(page.locator('[data-testid="sidebar-new-run"]')).toBeVisible();
  });

  test("/runs returns 200 (not 404)", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-on", "@invariant: flag-on project only");
    const response = await page.goto("/runs");
    expect(response?.status()).toBe(200);
  });

  test("/knowledge returns 200 and renders knowledge lens (not placeholder)", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "flag-on", "@invariant: flag-on project only");
    const response = await page.goto("/knowledge");
    expect(response?.status()).toBe(200);
    // Must NOT show the "part of Orchestrator" placeholder — real lens renders
    await expect(
      page.getByText(/Knowledge lens is part of the Orchestrator/i)
    ).not.toBeVisible();
  });
});
