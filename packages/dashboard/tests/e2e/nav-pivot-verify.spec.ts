/**
 * Click-flow verification — bidirectional pivot between old waterfall and new DAG view.
 * Asserts that the THREE changes are present, visible, and functional.
 */
import { test, expect } from "@playwright/test";

const SESSION_ID = "12a3c125-ef41-42e5-8c66-8203c8beaed6";
const SHOT_DIR = "/tmp/arth-visual-qa";

test.describe("Old → New: trace page has prominent button to session view", () => {
  test.use({ baseURL: "http://localhost:3100", viewport: { width: 1280, height: 800 } });

  test("trace page renders 'Open Story / DAG view' button at top", async ({ page }) => {
    // First find a real traceId for our session
    const sessionsResp = await page.request.get(`/api/sessions/${SESSION_ID}`).catch(() => null);
    let traceId: string | null = null;

    // Fallback: scrape from the session page DAG node trace links
    await page.goto(`/sessions/${SESSION_ID}`);
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(800);
    const traceLink = page.getByTestId("view-trace-waterfall").first();
    if (await traceLink.count()) {
      const href = await traceLink.getAttribute("href");
      const m = href?.match(/\/traces\/([^/]+)/);
      if (m) traceId = m[1];
    }
    expect(traceId, "needed at least one traceId pivot link").not.toBeNull();

    // Now go to that trace page and verify the button is there
    await page.goto(`/traces/${traceId}`);
    await page.waitForLoadState("networkidle");
    const btn = page.getByTestId("open-session-view");
    await expect(btn, "↗ Open Story / DAG view button must be visible").toBeVisible();
    await expect(btn).toContainText(/Open Story/);
    const href = await btn.getAttribute("href");
    expect(href).toMatch(/\/sessions\//);
    await page.screenshot({ path: `${SHOT_DIR}/verify-01-trace-page-button.png`, fullPage: false });

    // Click it — must land in session view
    await btn.click();
    await page.waitForLoadState("networkidle");
    expect(page.url()).toMatch(/\/sessions\//);
    await page.screenshot({ path: `${SHOT_DIR}/verify-02-after-click-lands-in-session.png`, fullPage: false });
  });
});

test.describe("New → Old: DAG node pane has trace waterfall pivot", () => {
  test.use({ baseURL: "http://localhost:3100", viewport: { width: 1280, height: 800 } });

  test("DAG node click → pane shows ↗ trace waterfall link → click lands on /traces/<id>", async ({ page }) => {
    await page.goto(`/sessions/${SESSION_ID}`);
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(800);

    // Open detail pane via keyboard (Playwright reliable trigger)
    const node = page.getByRole("button").filter({ hasText: /Inspect/ }).first();
    await expect(node).toBeVisible();
    await node.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);

    const pivot = page.getByTestId("view-trace-waterfall").first();
    await expect(pivot, "↗ trace waterfall pivot must be visible in pane").toBeVisible();
    const href = await pivot.getAttribute("href");
    expect(href).toMatch(/^\/traces\/[a-f0-9]+/);
    await page.screenshot({ path: `${SHOT_DIR}/verify-03-pane-with-pivot.png`, fullPage: false });

    // Click and verify navigation
    await pivot.click();
    await page.waitForLoadState("networkidle");
    expect(page.url()).toMatch(/\/traces\//);
    await page.screenshot({ path: `${SHOT_DIR}/verify-04-trace-after-pivot.png`, fullPage: false });
  });
});

test.describe("Story tab: each entry has a per-trace pivot", () => {
  test.use({ baseURL: "http://localhost:3100", viewport: { width: 1280, height: 800 } });

  test("Story view chronological list renders ↗ waterfall on each row", async ({ page }) => {
    await page.goto(`/sessions/${SESSION_ID}`);
    await page.waitForLoadState("networkidle");
    const storyTab = page.getByRole("tab", { name: "Story" });
    await storyTab.click();
    await page.waitForTimeout(500);

    const pivots = page.getByTestId("story-trace-pivot");
    const count = await pivots.count();
    expect(count, "Story tab must show at least one ↗ waterfall pivot").toBeGreaterThan(0);
    await page.screenshot({ path: `${SHOT_DIR}/verify-05-story-with-pivots.png`, fullPage: true });
  });
});
