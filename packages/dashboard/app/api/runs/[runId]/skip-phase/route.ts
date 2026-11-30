/**
 * POST /api/runs/[runId]/skip-phase — skip a pending phase (3.B-8)
 *
 * Body: { phaseId: string, ack_dependencies?: string[] }
 *
 * Codes:
 *   200 — skipped
 *   404 — run or phase not found
 *   409 — phase has unacknowledged dependencies (EC-12), or run not active
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRunsRepo, getRunControlQueue } from "@/lib/runs-runtime";
import { getPhaseDependencies } from "@arth/engine";

export const dynamic = "force-dynamic";

const BodySchema = z.object({
  phaseId: z.string().min(1, "phaseId is required"),
  ack_dependencies: z.array(z.string()).optional(),
});


const SKIPPABLE_STATUSES = new Set(["pending", "running", "awaiting_gate", "awaiting_input"]);
const ACTIVE_RUN_STATUSES = new Set([
  "queued",
  "planning",
  "running",
  "paused",
  "awaiting_user",
  "awaiting_gate",
]);

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { runId } = await ctx.params;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = BodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { phaseId, ack_dependencies = [] } = parsed.data;

  const repo = getRunsRepo();
  const control = getRunControlQueue();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  if (!ACTIVE_RUN_STATUSES.has(run.status)) {
    return NextResponse.json(
      {
        error: `Run is not active (status: ${run.status})`,
        code: "not_active",
      },
      { status: 409 }
    );
  }

  // Find the phase
  const phases = await repo.listPhasesByRun(runId);
  const phase = phases.find((p) => p.id === phaseId);
  if (!phase) {
    return NextResponse.json({ error: "Phase not found" }, { status: 404 });
  }

  if (!SKIPPABLE_STATUSES.has(phase.status)) {
    return NextResponse.json(
      {
        error: `Phase cannot be skipped in state: ${phase.status}`,
        code: "not_skippable",
      },
      { status: 409 }
    );
  }

  // EC-12: dependency check (MED #9: sourced from canonical getPhaseDependencies in engine)
  const phaseDeps = getPhaseDependencies(phase.phase);
  const ackedSet = new Set(ack_dependencies);
  const unhandled = phaseDeps.filter((d) => !ackedSet.has(d));

  if (unhandled.length > 0) {
    return NextResponse.json(
      {
        error: `Cannot skip ${phase.phase}: unacknowledged dependencies`,
        code: "dependency_required",
        requires: unhandled,
      },
      { status: 409 }
    );
  }

  // Mark phase as skipped via control queue (runner checks isSkipped before starting)
  control.skip(runId, phaseId, ack_dependencies);

  // MED #10: report honest status — only return "skipped" if we actually
  // wrote the skipped state. For running/awaiting phases, the runner observes
  // the control queue signal and transitions on the next boundary check.
  if (phase.status === "pending") {
    await repo.updatePhaseStatus(phaseId, "skipped", { endedAt: new Date() });
    return NextResponse.json({ phaseId, status: "skipped" });
  }

  // Phase is running or awaiting_gate/awaiting_input — skip is requested but not
  // yet applied. The runner will apply it on next phase boundary.
  return NextResponse.json({ phaseId, status: "skip_requested" });
}
