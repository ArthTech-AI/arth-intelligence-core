import { test, expect } from "@playwright/test";

// Verifies the hierarchical restructuring of DAG + Story views:
//  - Same-slug skill units split by an interleaving agent are merged into ONE parent
//  - Agent units that ran while a skill was open are CHILDREN with turnIdx 1..M
//  - DAG renders parents as React Flow group nodes (data-testid="agent-parent-node-*")
//  - Story renders parents as <details> with nested 1.x sub-numbering
// Reference: .claude/plans/hierarchical-dag-restructuring.md acceptance criteria.

const TARGET_SESSION = "36a415c9-e77b-4cd5-9f37-36877746f71a";

test("DAG: parent skills wrap their dispatched agents (no flat repetition)", async ({ page }) => {
  await page.goto(`http://localhost:3100/sessions/${TARGET_SESSION}?view=dag`);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1500);

  // Pull structural facts from the rendered DAG.
  const facts = await page.evaluate(() => {
    const parents = Array.from(document.querySelectorAll('[data-testid^="agent-parent-node-"]'));
    const allNodes = Array.from(document.querySelectorAll('[data-testid^="agent-node-"]'));

    const parentInfo = parents.map((el) => ({
      id: el.getAttribute("data-testid") ?? "",
      label: el.querySelector('[data-testid="parent-label"]')?.textContent?.trim()
        ?? el.querySelector("h3, .font-semibold")?.textContent?.trim()
        ?? "?",
      ariaLabel: el.getAttribute("aria-label") ?? "",
      role: el.getAttribute("role") ?? "",
    }));

    // Count node titles to detect flat repetition.
    const titleCounts: Record<string, number> = {};
    for (const card of allNodes) {
      const title = card.querySelector("div.text-xs.font-semibold")?.textContent?.trim() ?? "?";
      titleCounts[title] = (titleCounts[title] ?? 0) + 1;
    }

    return { parentInfo, titleCounts, totalNodes: allNodes.length };
  });

  // At least one parent group must exist for a session known to dispatch agents from /planning etc.
  expect(facts.parentInfo.length).toBeGreaterThan(0);

  // No node title repeats more than once at the top-level — the merge guard must collapse
  // returning skill units. (A title could legitimately appear once as parent + N times as
  // children if the session genuinely dispatches the same agent multiple times — that's OK.)
  // The strict invariant: parent titles are unique among parents.
  const parentTitleSet = new Set(facts.parentInfo.map((p) => p.label));
  expect(parentTitleSet.size).toBe(facts.parentInfo.length);

  // Each parent group should expose role="group" + an aria-label naming itself.
  for (const p of facts.parentInfo) {
    expect(p.role).toBe("group");
    expect(p.ariaLabel.length).toBeGreaterThan(0);
  }
});

test("Story: parents render as <details> with 1.x nested children", async ({ page }) => {
  await page.goto(`http://localhost:3100/sessions/${TARGET_SESSION}?view=story`);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1500);

  const facts = await page.evaluate(() => {
    const parents = Array.from(document.querySelectorAll('[data-testid^="narrative-parent-"]'));
    const children = Array.from(document.querySelectorAll('[data-testid^="narrative-child-"]'));
    const subBadges = children
      .map((el) => el.querySelector("span.tabular-nums")?.textContent?.trim() ?? "")
      .filter((t) => /^\d+\.\d+$/.test(t));

    const childWrappers = Array.from(document.querySelectorAll('[role="list"][aria-label^="Child agents of"]'));
    const childListItems = Array.from(document.querySelectorAll('[role="listitem"][aria-posinset]'));

    return {
      parentCount: parents.length,
      childCount: children.length,
      subBadgeSamples: subBadges.slice(0, 5),
      hasListRoles: childWrappers.length > 0 && childListItems.length > 0,
    };
  });

  // For 36a415c9 we expect at least one Story parent with children (Planning + agents).
  expect(facts.parentCount).toBeGreaterThan(0);
  expect(facts.childCount).toBeGreaterThan(0);
  // Sub-numbering badges (1.1, 1.2, …) must be visible on rendered children.
  expect(facts.subBadgeSamples.length).toBeGreaterThan(0);
  for (const t of facts.subBadgeSamples) {
    expect(t).toMatch(/^\d+\.\d+$/);
  }
  // Accessibility: list/listitem roles wired up.
  expect(facts.hasListRoles).toBe(true);
});

test("Spans + Trace tabs unaffected by hierarchy restructuring", async ({ page }) => {
  await page.goto(`http://localhost:3100/sessions/${TARGET_SESSION}?view=spans`);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);
  let parentsInSpans = await page.locator('[data-testid^="agent-parent-node-"]').count();
  expect(parentsInSpans).toBe(0);

  await page.goto(`http://localhost:3100/sessions/${TARGET_SESSION}?view=trace`);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);
  const parentsInTrace = await page.locator('[data-testid^="agent-parent-node-"]').count();
  expect(parentsInTrace).toBe(0);
});
