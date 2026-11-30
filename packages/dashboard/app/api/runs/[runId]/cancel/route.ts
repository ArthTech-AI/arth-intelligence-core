/**
 * POST /api/runs/[runId]/cancel — cancel a run (3.B-4)
 *
 * Codes:
 *   200 — cancelled
 *   404 — run not found
 *   409 — run already in terminal state
 *   423 — ship gate locked (git push in flight, EC-H)
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRunsRepo, getRunRunner, getRunEventBus } from "@/lib/runs-runtime";

export const dynamic = "force-dynamic";

const BodySchema = z.object({
  reason: z.string().max(500).optional(),
});


interface RouteContext {
  params: Promise<{ runId: string }>;
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { runId } = await ctx.params;

  let rawBody: unknown = {};
  try {
    rawBody = await req.json();
  } catch {
    // body is optional
  }

  const parsed = BodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const repo = getRunsRepo();
  const runner = getRunRunner();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  // EC-H: 423 if ship gate is locked (git push in flight)
  if (run.shipGateLockedAt !== null && run.shipGateLockedAt !== undefined) {
    return NextResponse.json(
      {
        error: "Cannot cancel: git push is in flight. Wait for it to complete or fail.",
        code: "ship_gate_locked",
      },
      { status: 423 }
    );
  }

  // HIGH #4: CAS — atomically transition to "cancelled" only if still in a
  // cancellable state. Eliminates the TOCTOU race where the runner completes
  // the run between our getRun check and the updateRunStatus write.
  const cancellableStatuses = [
    "queued", "planning", "running", "paused", "awaiting_user", "awaiting_gate",
  ] as const;

  const priorStatus = run.status;
  const ok = await repo.compareAndSetRunStatus(runId, [...cancellableStatuses], "cancelled");
  if (!ok) {
    return NextResponse.json(
      { error: "Run already in terminal state", code: "run_terminal" },
      { status: 409 }
    );
  }

  // #86: Write audit event — fire-and-forget, never block the response
  void repo.recordSecurityEvent(runId, "run_cancelled", {
    prior_status: priorStatus,
    cancelled_at: new Date().toISOString(),
    request_origin: req.headers.get("x-forwarded-for") ?? "local",
  }).catch((err) => console.error("[AUDIT FAIL]", err));

  // Cancel via runner (idempotent — fires AbortController + rejects pending gate promises).
  runner.cancelRun(runId);

  // Close any still-open questions so the run-detail UI stops rendering a
  // live question card on a terminated run. Without this, navigating to a
  // cancelled / failed run from history shows an actionable "Submit Answer"
  // affordance that hits 409 on submit.
  void repo.cancelOpenQuestionsForRun(runId).catch((err) =>
    console.error("[cancelOpenQuestionsForRun]", err),
  );

  // Publish run.terminal so subscribed clients flip to cancelled state without
  // a manual refresh. Without this the run-detail UI keeps showing controls
  // (Inject / Pause / etc.) until the next page reload.
  getRunEventBus().publish({
    type: "run.terminal",
    status: "cancelled",
    runId,
    reason: "user_cancelled",
    costUsd: 0,
  });

  return NextResponse.json({ runId, status: "cancelled" });
}
