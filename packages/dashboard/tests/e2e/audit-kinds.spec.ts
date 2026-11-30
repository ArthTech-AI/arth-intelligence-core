import { test } from "@playwright/test";

test("audit kind labels rendered in DAG view", async ({ page }) => {
  for (const sessionId of [
    "12a3c125-ef41-42e5-8c66-8203c8beaed6",
    "36a415c9-e77b-4cd5-9f37-36877746f71a",
    "2faa21c8-72f8-416c-879a-439564e9a33a",
  ]) {
    await page.goto(`http://localhost:3100/sessions/${sessionId}?view=dag`);
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(1500);
    const counts = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('[data-testid^="agent-node-"]'));
      const out: Record<string, number> = {};
      for (const card of cards) {
        const badge = card.querySelector('span[class*="text-emerald"], span[class*="text-sky"], span[class*="text-violet"], span[class*="text-zinc-400"]')?.textContent?.trim() ?? "?";
        const title = card.querySelector('div.text-xs.font-semibold')?.textContent?.trim() ?? "?";
        const key = `badge=${badge} | title=${title}`;
        out[key] = (out[key] ?? 0) + 1;
      }
      return { total: cards.length, breakdown: out };
    });
    console.log(`SESSION ${sessionId}:`, JSON.stringify(counts, null, 2));
  }
});
