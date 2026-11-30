/**
 * GET /api/runs/[runId] — run detail (3.B-3)
 *
 * Returns: { run, phases, openQuestions, lastNarration }
 * DS-7: when current_phase = ship, includes shipSummary stub.
 *
 * Codes: 200, 404
 */

import { NextRequest, NextResponse } from "next/server";
import { getRunsRepo } from "@/lib/runs-runtime";
import { serializeBigIntToNumber } from "@/lib/serialize-bigint";

export const dynamic = "force-dynamic";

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

  const [phases, openQuestions, recentNarration] = await Promise.all([
    repo.listPhasesByRun(runId),
    repo.listOpenQuestions(runId),
    repo.listNarrationFromSeq(runId, 0, 1), // last narration only
  ]);

  const lastNarration = recentNarration[recentNarration.length - 1] ?? null;

  // shipSummary populated by /review-pr or runner inspection in Phase 5; omitted when unavailable per DS-7.
  // HIGH #6: omit shipSummary entirely (undefined) rather than returning null fields.
  // The UI must check `if (run.shipSummary) { ... }` rather than coerce nulls.
  // No stub object with null values — that would mislead consumers.

  return NextResponse.json(
    serializeBigIntToNumber({
      run,
      phases,
      openQuestions,
      lastNarration,
    }) as Record<string, unknown>,
  );
}
