/**
 * Visual QA sweep — arth-intelligence DAG feature
 * Captures fullPage screenshots for 3 sessions × 3 viewports × 4 states
 * into /tmp/arth-visual-qa/
 *
 * Run:
 *   BASE_URL=http://localhost:3100 npx playwright test tests/e2e/visual-sweep.spec.ts --timeout=60000
 */

import { test } from "@playwright/test";
import path from "path";
import fs from "fs";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3100";
const OUT_DIR = "/tmp/arth-visual-qa";

// Sessions to capture
const SESSIONS = {
  ARTH_FRESH:   "12a3c125-ef41-42e5-8c66-8203c8beaed6", // 14 spans, parent_span_id linkage
  REAL:       "2faa21c8-72f8-416c-879a-439564e9a33a", // 15 spans, Conversation node
  LARGE_PGGENAI: "36a415c9-e77b-4cd5-9f37-36877746f71a", // 117 spans
};

// Viewports
const VIEWPORTS = [
  { name: "desktop",  width: 1280, height: 800  },
  { name: "tablet",   width: 768,  height: 1024 },
  { name: "mobile",   width: 375,  height: 812  },
];

// CSS to suppress animations for deterministic captures
const ANIMATION_SUPPRESS = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    transition-duration: 0s !important;
    animation-delay: 0s !important;
    transition-delay: 0s !important;
  }
`;

function slug(str: string): string {
  return str.replace(/\//g, "-").replace(/^-/, "") || "home";
}

function screenshotPath(name: string): string {
  return path.join(OUT_DIR, `${name}.png`);
}

test.beforeAll(() => {
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
});

// ─── Hub home: / ─────────────────────────────────────────────────────────────

test.describe("Hub home — /", () => {
  for (const vp of VIEWPORTS) {
    test(`hub-home-${vp.name}-${vp.width}x${vp.height}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`${BASE_URL}/`);
      await page.waitForLoadState("networkidle");
      await page.addStyleTag({ content: ANIMATION_SUPPRESS });
      await page.waitForTimeout(600);
      await page.screenshot({ path: screenshotPath(`home-${vp.width}x${vp.height}`), fullPage: true });
    });
  }
});

// ─── Sessions list: /sessions ─────────────────────────────────────────────────

test.describe("Sessions list — /sessions", () => {
  for (const vp of VIEWPORTS) {
    test(`sessions-list-${vp.name}-${vp.width}x${vp.height}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`${BASE_URL}/sessions`);
      await page.waitForLoadState("networkidle");
      await page.addStyleTag({ content: ANIMATION_SUPPRESS });
      await page.waitForTimeout(600);
      await page.screenshot({ path: screenshotPath(`sessions-${vp.width}x${vp.height}`), fullPage: true });
    });
  }
});

// ─── Session DAG — 4 states per session × 3 viewports ────────────────────────

const SESSION_CASES = [
  { key: "arth-fresh",  id: SESSIONS.ARTH_FRESH },
  { key: "acme-app",      id: SESSIONS.REAL },
  { key: "large-pggenai", id: SESSIONS.LARGE_PGGENAI },
];

for (const sess of SESSION_CASES) {
  test.describe(`Session ${sess.key}`, () => {

    // State 1: DAG tab default (no node selected)
    for (const vp of VIEWPORTS) {
      test(`${sess.key}-dag-default-${vp.name}-${vp.width}x${vp.height}`, async ({ page }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${BASE_URL}/sessions/${sess.id}`);
        await page.waitForLoadState("networkidle");
        await page.addStyleTag({ content: ANIMATION_SUPPRESS });
        // Ensure DAG canvas is visible (or wait up to 8s)
        await page.locator('[data-testid="agent-dag-canvas"]').waitFor({ timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(800);
        await page.screenshot({
          path: screenshotPath(`${sess.key}-dag-default-${vp.width}x${vp.height}`),
          fullPage: true,
        });
      });
    }

    // State 2: DAG tab with node clicked (pane open)
    for (const vp of VIEWPORTS) {
      test(`${sess.key}-dag-pane-open-${vp.name}-${vp.width}x${vp.height}`, async ({ page }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${BASE_URL}/sessions/${sess.id}`);
        await page.waitForLoadState("networkidle");
        await page.addStyleTag({ content: ANIMATION_SUPPRESS });
        await page.locator('[data-testid="agent-dag-canvas"]').waitFor({ timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(600);

        // Attempt to open node pane via keyboard (React Flow reliable path)
        const firstNode = page.locator('[data-testid^="agent-node-"]').first();
        const nodeVisible = await firstNode.isVisible().catch(() => false);
        if (nodeVisible) {
          await firstNode.focus().catch(() => {});
          await page.keyboard.press("Enter");
          await page.locator('[data-testid="agent-detail-drawer"]').waitFor({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(300);
        }
        await page.screenshot({
          path: screenshotPath(`${sess.key}-dag-pane-open-${vp.width}x${vp.height}`),
          fullPage: true,
        });
      });
    }

    // State 3: Story tab
    for (const vp of VIEWPORTS) {
      test(`${sess.key}-story-${vp.name}-${vp.width}x${vp.height}`, async ({ page }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${BASE_URL}/sessions/${sess.id}`);
        await page.waitForLoadState("networkidle");
        await page.addStyleTag({ content: ANIMATION_SUPPRESS });
        await page.waitForTimeout(600);
        const storyTab = page.getByRole("tab", { name: "Story" });
        const tabVisible = await storyTab.isVisible().catch(() => false);
        if (tabVisible) {
          await storyTab.click();
          await page.waitForTimeout(400);
        }
        await page.screenshot({
          path: screenshotPath(`${sess.key}-story-${vp.width}x${vp.height}`),
          fullPage: true,
        });
      });
    }

    // State 4: Spans tab
    for (const vp of VIEWPORTS) {
      test(`${sess.key}-spans-${vp.name}-${vp.width}x${vp.height}`, async ({ page }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${BASE_URL}/sessions/${sess.id}`);
        await page.waitForLoadState("networkidle");
        await page.addStyleTag({ content: ANIMATION_SUPPRESS });
        await page.waitForTimeout(600);
        const spansTab = page.getByRole("tab", { name: "Spans" });
        const tabVisible = await spansTab.isVisible().catch(() => false);
        if (tabVisible) {
          await spansTab.click();
          await page.waitForTimeout(400);
        }
        await page.screenshot({
          path: screenshotPath(`${sess.key}-spans-${vp.width}x${vp.height}`),
          fullPage: true,
        });
      });
    }
  });
}
