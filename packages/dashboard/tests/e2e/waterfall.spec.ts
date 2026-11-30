/**
 * Smoke test: session-waterfall UI
 *
 * Prerequisites:
 *   - Dashboard running at http://localhost:3000
 *   - Engine running at http://localhost:4319 (OTLP receiver)
 *
 * This test seeds a minimal OTLP trace with 5 spans, navigates to the
 * trace detail page, and asserts the waterfall renders correctly.
 *
 * Run: pnpm exec playwright test tests/e2e/waterfall.spec.ts
 */

import { test, expect } from "@playwright/test";

// ─── Constants ────────────────────────────────────────────────────────────────

const ENGINE_URL = process.env.ENGINE_URL ?? "http://localhost:4319";

// ─── Seed helpers ─────────────────────────────────────────────────────────────

function makeSpan(
  traceId: string,
  spanId: string,
  parentSpanId: string | null,
  name: string,
  startOffsetMs: number,
  durationMs: number,
): object {
  const startNs = (BigInt(Date.now()) * BigInt(1_000_000) + BigInt(startOffsetMs * 1_000_000)).toString();
  const endNs = (BigInt(startNs) + BigInt(durationMs * 1_000_000)).toString();

  return {
    traceId,
    spanId,
    parentSpanId: parentSpanId ?? undefined,
    name,
    kind: 1,
    startTimeUnixNano: startNs,
    endTimeUnixNano: endNs,
    attributes: [
      { key: "session.id", value: { stringValue: "smoke-test-session" } },
      { key: "service.name", value: { stringValue: "claude-agents-test" } },
    ],
    status: { code: 1 }, // OK
    events: [],
    links: [],
  };
}

async function seedTrace(): Promise<string> {
  const traceId = Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 16).toString(16),
  ).join("");

  const spans = [
    makeSpan(traceId, "s1000000000000001", null, "session.start", 0, 5000),
    makeSpan(traceId, "s1000000000000002", "s1000000000000001", "user.prompt", 100, 500),
    makeSpan(traceId, "s1000000000000003", "s1000000000000001", "agent.start", 600, 3000),
    makeSpan(traceId, "s1000000000000004", "s1000000000000003", "tool.use", 800, 1500),
    makeSpan(traceId, "s1000000000000005", "s1000000000000001", "session.end", 5000, 50),
  ];

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "claude-agents-test" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "smoke-test" },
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
    throw new Error(
      `Engine /v1/traces returned ${res.status}: ${await res.text()}`,
    );
  }

  return traceId;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

test.describe("Waterfall smoke tests", () => {
  let traceId: string;

  test.beforeAll(async () => {
    // Attempt to seed — skip if engine is not running
    try {
      traceId = await seedTrace();
    } catch (err) {
      console.warn("[waterfall.spec] Skipping — engine not reachable:", err);
    }
  });

  test("trace detail page renders waterfall with 5 spans", async ({ page }) => {
    // Skip if we couldn't seed
    if (!traceId) {
      test.skip();
      return;
    }

    // Wait briefly for the engine to persist spans
    await page.waitForTimeout(1500);

    await page.goto(`/traces/${traceId}`);

    // Page title should contain the short trace ID
    const shortId = traceId.slice(0, 8);
    await expect(page.locator("h1")).toContainText(`#${shortId}`, {
      timeout: 10_000,
    });

    // Stat tile should show 5 spans
    await expect(page.getByText("5", { exact: false })).toBeVisible();

    // Waterfall section heading is present
    await expect(
      page.getByRole("heading", { name: /trace waterfall/i }),
    ).toBeVisible();

    // 5 span rows are rendered (treeitem role)
    const rows = page.locator('[role="treeitem"]');
    await expect(rows).toHaveCount(5, { timeout: 8_000 });

    // Click a span row and confirm detail expands (span-detail content appears)
    await rows.first().click();
    await expect(page.locator("text=Span ID")).toBeVisible({ timeout: 3_000 });
  });

  test("traces list page renders without error", async ({ page }) => {
    await page.goto("/traces");
    await expect(page.locator("h1")).toContainText("Traces");
    // Should not have an unhandled error overlay
    await expect(page.locator("body")).not.toContainText("Application error");
  });
});
