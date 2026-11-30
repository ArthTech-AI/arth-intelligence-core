/**
 * POST /api/runs/[runId]/pause — pause a run (3.B-5)
 *
 * Codes:
 *   200 — paused (or already paused)
 *   409 — run not in a pausable state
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

  // HIGH #4: CAS — atomically transition to "paused" only if currently in a
  // pausable state. Eliminates TOCTOU vs runner writes.
  const ok = await repo.compareAndSetRunStatus(
    runId,
    ["running", "planning", "awaiting_user", "awaiting_gate"],
    "paused"
  );
  if (!ok) {
    return NextResponse.json(
      {
        error: `Run cannot be paused in state: ${run.status}`,
        code: "not_pausable",
      },
      { status: 409 }
    );
  }

  // Signal the control queue AFTER CAS succeeds.
  control.pause(runId);

  // Notify SSE subscribers so the UI shows "paused" state without waiting for
  // the next runner-emitted event (the runner only checks shouldPause between
  // SDK yields, which can be several seconds apart with async tools).
  const bus = getRunEventBus();
  bus.publish({ type: "resync", runId, scope: "run", currentSeq: bus.currentSeq(runId) });

  return NextResponse.json({ runId, status: "paused" });
}
