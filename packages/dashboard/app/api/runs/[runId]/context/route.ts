/**
 * GET /api/runs/[runId]/context — read-only context bundle for ask-arth meta-agent (3.B-14, DS-13)
 *
 * Returns:
 *   { plan_md, run, phases, recent_narration, recent_spans }
 *
 * Token budget:
 *   plan_md         ≤ 20KB (truncated with marker)
 *   recent_narration ≤ 50 rows
 *   recent_spans    ≤ 20 rows (from spans table via run's sessions)
 *
 * Codes: 200, 404
 */

import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import { getRunsRepo } from "@/lib/runs-runtime";
import { getProjectById } from "@/lib/queries";
import { findPlanPath } from "@/lib/plan-paths";

export const dynamic = "force-dynamic";

const PLAN_MD_MAX_BYTES = 20 * 1024; // 20KB
const NARRATION_LIMIT = 50;

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export async function GET(_req: NextRequest, ctx: RouteContext) {
  const { runId } = await ctx.params;

  const repo = getRunsRepo();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  const [phases, narration] = await Promise.all([
    repo.listPhasesByRun(runId),
    repo.listNarrationFromSeq(runId, 0, NARRATION_LIMIT),
  ]);

  // Load plan markdown (token-budgeted)
  // HIGH #3: assertSafePlanPath validates featureName + containment; returns 422 on violation.
  let planMd = "";
  const project = await getProjectById(run.projectId).catch(() => null);
  if (project?.path) {
    const options = run.options as Record<string, unknown>;
    const featureName =
      (options["feature_name"] as string | undefined) ??
      run.goal
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60);

    let planPath: string | null;
    try {
      planPath = await findPlanPath(project.path, featureName);
    } catch (err) {
      const code = err instanceof Error ? err.message : "invalid_feature_name";
      return NextResponse.json({ code, error: "Invalid plan path" }, { status: 422 });
    }

    if (planPath) {
      try {
        const raw = await fs.readFile(planPath, "utf-8");
        if (Buffer.byteLength(raw, "utf-8") > PLAN_MD_MAX_BYTES) {
          planMd =
            raw.slice(0, PLAN_MD_MAX_BYTES) +
            "\n\n[plan truncated at 20KB token budget]";
        } else {
          planMd = raw;
        }
      } catch {
        // Plan file missing or unreadable — context still useful without it
        planMd = "";
      }
    }
  }

  // Recent spans: spans are keyed by traceId, not by runId directly.
  // The join path is run → run_phases.session_id → sessions.id → traces.session_id → spans.
  // For v1, we omit spans from the context bundle (requires multi-hop join not in repo layer).
  // Phase 5 can wire this up via a dedicated repo method.
  const recentSpans: unknown[] = [];

  return NextResponse.json({
    plan_md: planMd,
    run,
    phases,
    recent_narration: narration,
    recent_spans: recentSpans,
  });
}
