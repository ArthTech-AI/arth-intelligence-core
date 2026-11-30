/**
 * GET /api/scores — the arth-router history-signal adapter
 * (ARTH_ROUTER_HISTORY_SOURCE=http points ARTH_ROUTER_HISTORY_URL here).
 *
 * Serves tool/harness quality evidence in the router's history schema:
 *   {"scores": [{"harness", "model", "task_type", "repo", "quality", "runs"}]}
 *
 * `repo` is the canonical project id (#112: owner/repo slug when known);
 * task types are underscore-normalized to the router's vocabulary
 * ("code-review" → "code_review"). The router abstains below its own
 * min-runs threshold, so we export everything with runs ≥ 1.
 */

import type { Hono } from "hono";
import { gte } from "drizzle-orm";
import { toolScores } from "../state/schema.js";
import { getDb } from "./utils.js";

function routerTaskType(taskType: string): string {
  return taskType.replace(/-/g, "_").replace(/^pr_creation$/, "implementation");
}

export function registerScoresRoutes(app: Hono): void {
  app.get("/api/scores", async (c) => {
    try {
      const rows = await getDb()
        .select()
        .from(toolScores)
        .where(gte(toolScores.totalRuns, 1));
      const scores = rows.map((r) => ({
        harness: r.tool,
        model: null as string | null,
        task_type: routerTaskType(r.taskType),
        repo: r.projectId,
        quality: r.qualityScore,
        runs: r.totalRuns,
      }));
      return c.json({ scores });
    } catch (err) {
      console.error("[arth-engine] /api/scores failed:", err);
      return c.json({ scores: [] }, 200); // router treats empty as abstain
    }
  });
}
