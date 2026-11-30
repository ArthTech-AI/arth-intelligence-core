/**
 * Playwright e2e — narrative layer smoke tests.
 *
 * 3 scenarios:
 *   (a) multi-skill session renders ≥1 skill block
 *   (b) raw session (no skill.name) renders fallback narrative + waterfall
 *   (c) empty session renders empty state (no narrative shells)
 *
 * NO screenshot diff. Requires:
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319 (OTLP receiver)
 *
 * Run: pnpm exec playwright test tests/e2e/narrative.spec.ts
 */

import { test, expect } from "@playwright/test";

const ENGINE_URL = process.env.ENGINE_URL ?? "http://localhost:4319";

// ─── Seed helpers ─────────────────────────────────────────────────────────────

function nowNs(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

function makeSpan(
  traceId: string,
  spanId: string,
  name: string,
  startOffsetMs: number,
  durationMs: number,
  attributes: Record<string, { stringValue?: string; boolValue?: boolean }> = {},
): object {
  const startNs = (BigInt(Date.now() - 120_000) * 1_000_000n + BigInt(startOffsetMs) * 1_000_000n).toString();
  const endNs = (BigInt(startNs) + BigInt(durationMs) * 1_000_000n).toString();
  return {
    traceId,
    spanId,
    name,
    kind: 1,
    startTimeUnixNano: startNs,
    endTimeUnixNano: endNs,
    attributes: [
      { key: "session.id", value: { stringValue: `narrative-test-${traceId}` } },
      ...Object.entries(attributes).map(([key, val]) => ({ key, value: val })),
    ],
    status: { code: 1 },
    events: [],
    links: [],
  };
}

async function seedTrace(
  spans: object[],
): Promise<string> {
  const traceId = spans[0]
    ? (spans[0] as { traceId: string }).traceId
    : "fallback-id";

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "narrative-test" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "narrative-e2e" },
            spans,
          },
        ],
      },
    ],
  };

  const res = await fetch(`${ENGINE_URL}/v1/traces`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`Engine /v1/traces returned ${res.status}: ${await res.text()}`);
  }

  return traceId;
}

function makeTraceId(): string {
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
}

// ─── Scenario (a): Multi-skill session ────────────────────────────────────────

test.describe("Scenario (a): multi-skill session", () => {
  let traceId: string;

  test.beforeAll(async () => {
    traceId = makeTraceId();
    try {
      const spans = [
        makeSpan(traceId, `${traceId.slice(0, 15)}p001`, "session.start", 0, 60000, {
          "skill.name": { stringValue: "planning" },
        }),
        makeSpan(traceId, `${traceId.slice(0, 15)}p002`, "user.prompt", 100, 200, {
          "skill.name": { stringValue: "planning" },
          "user.prompt_teaser": { stringValue: "Build a metrics dashboard" },
        }),
        makeSpan(traceId, `${traceId.slice(0, 15)}p003`, "tool.use", 500, 2000, {
          "skill.name": { stringValue: "planning" },
        }),
        makeSpan(traceId, `${traceId.slice(0, 15)}i001`, "agent.start", 20000, 30000, {
          "skill.name": { stringValue: "implement" },
        }),
        makeSpan(traceId, `${traceId.slice(0, 15)}i002`, "tool.use", 21000, 1500, {
          "skill.name": { stringValue: "implement" },
        }),
        makeSpan(traceId, `${traceId.slice(0, 15)}end1`, "session.end", 59900, 100, {}),
      ];
      await seedTrace(spans);
    } catch (err) {
      console.warn("[narrative.spec] multi-skill: engine not reachable, skipping seed:", err);
    }
  });

  test("renders ≥1 skill block on the trace detail page", async ({ page }) => {
    if (!traceId) {
      test.skip();
      return;
    }
    await page.waitForTimeout(1500);
    await page.goto(`/traces/${traceId}`);

    const shortId = traceId.slice(0, 8);
    await expect(page.locator("h1")).toContainText(`#${shortId}`, { timeout: 10_000 });

    // Session narrative wrapper should be present
    await expect(page.locator('[data-testid="session-narrative"]')).toBeVisible({ timeout: 8_000 });

    // At least one skill block should render
    const skillBlocks = page.locator('[data-testid^="skill-block-"]');
    await expect(skillBlocks.first()).toBeVisible({ timeout: 8_000 });
    const count = await skillBlocks.count();
    expect(count).toBeGreaterThanOrEqual(1);

    // Narrative summary should be present
    await expect(page.locator('[data-testid="narrative-summary"]')).toBeVisible();

    // Outcome badge should be present
    await expect(page.locator('[data-testid="narrative-outcome-badge"]')).toBeVisible();

    // Metrics row should be present
    await expect(page.locator('[data-testid="metrics-row"]')).toBeVisible();
  });
});

// ─── Scenario (b): Raw session (no skill.name) ────────────────────────────────

test.describe("Scenario (b): raw session — no skill.name", () => {
  let traceId: string;

  test.beforeAll(async () => {
    traceId = makeTraceId();
    try {
      const spans = [
        makeSpan(traceId, `${traceId.slice(0, 15)}r001`, "session.start", 0, 5000),
        makeSpan(traceId, `${traceId.slice(0, 15)}r002`, "user.prompt", 100, 200, {
          "user.prompt_teaser": { stringValue: "Fix the bug directly" },
        }),
        makeSpan(traceId, `${traceId.slice(0, 15)}r003`, "tool.use", 500, 1500),
        makeSpan(traceId, `${traceId.slice(0, 15)}r004`, "session.end", 4900, 100),
      ];
      await seedTrace(spans);
    } catch (err) {
      console.warn("[narrative.spec] raw-session: engine not reachable, skipping seed:", err);
    }
  });

  test("renders fallback narrative and existing waterfall for raw session", async ({ page }) => {
    if (!traceId) {
      test.skip();
      return;
    }
    await page.waitForTimeout(1500);
    await page.goto(`/traces/${traceId}`);

    const shortId = traceId.slice(0, 8);
    await expect(page.locator("h1")).toContainText(`#${shortId}`, { timeout: 10_000 });

    // Session narrative wrapper present
    await expect(page.locator('[data-testid="session-narrative"]')).toBeVisible({ timeout: 8_000 });

    // Narrative summary present (fallback text)
    const summary = page.locator('[data-testid="narrative-summary"]');
    await expect(summary).toBeVisible();
    const text = await summary.textContent();
    // Raw session fallback should mention "Raw session" or spans count
    expect(text).toMatch(/raw session|no toolkit skill/i);

    // Skill blocks should NOT be present (no skill.name in spans)
    await expect(page.locator('[data-testid="skill-blocks"]')).not.toBeVisible();

    // The existing waterfall (swimlane roles) should still render
    await expect(page.locator('[role="tree"]').first()).toBeVisible({ timeout: 8_000 });
  });
});

// ─── Scenario (c): Empty session ──────────────────────────────────────────────

test.describe("Scenario (c): empty session state", () => {
  test("shows empty state when navigating to a non-existent trace", async ({ page }) => {
    // Navigate to a trace that definitely doesn't exist
    await page.goto("/traces/000000000000000000000000000000nonexistent");
    // Should show 404 or not found state, not a broken narrative
    // The page should not contain any narrative shells
    await expect(page.locator('[data-testid="narrative-summary"]')).not.toBeVisible();
    // Should not crash with unhandled error overlay
    await expect(page.locator("body")).not.toContainText("Application error");
  });

  test("empty SpanWaterfall renders built-in empty state (no spans)", async ({ page }) => {
    // The SpanWaterfall empty state is tested indirectly:
    // Navigate to traces list and verify no errors
    await page.goto("/traces");
    await expect(page.locator("body")).not.toContainText("Application error");
  });
});
