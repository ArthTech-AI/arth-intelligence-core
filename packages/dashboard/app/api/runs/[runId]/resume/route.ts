/**
 * POST /api/runs/[runId]/resume — resume a paused run (3.B-6)
 *
 * Codes:
 *   200 — resumed
 *   409 — run not paused
 */

import { NextRequest, NextResponse } from "next/server";
import { getRunsRepo, getRunControlQueue, getRunEventBus } from "@/lib/runs-runtime";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export async function POST(_req: NextRequest, ctx: RouteContext) {
  const { runId } = await ctx.params;

  const repo = getRunsRepo();
  const control = getRunControlQueue();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  // HIGH #4: CAS — atomically transition from paused→running only.
  // Eliminates TOCTOU vs runner writes.
  const ok = await repo.compareAndSetRunStatus(runId, ["paused"], "running");
  if (!ok) {
    return NextResponse.json(
      {
        error: `Run is not paused (current status: ${run.status})`,
        code: "not_paused",
      },
      { status: 409 }
    );
  }

  control.resume(runId);

  // Notify SSE subscribers so the UI reflects "running" state without waiting for
  // the next runner-emitted event (mirrors the resync published by pause/route.ts).
  const bus = getRunEventBus();
  bus.publish({ type: "resync", runId, scope: "run", currentSeq: bus.currentSeq(runId) });

  return NextResponse.json({ runId, status: "running" });
}
