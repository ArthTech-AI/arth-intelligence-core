/**
 * POST /api/runs/[runId]/phases/[phaseId]/confirm-ship — confirm or abort ship gate (3.B-12)
 *
 * Body: { confirmed: boolean, prTitle?: string }
 *
 * Confirm-ship contract (plan spec):
 *   confirmed=true  → repo.setShipGateConfirmed(runId, true) THEN runner.resolveGate(runId, phaseId, true)
 *   confirmed=false → runner.resolveGate(runId, phaseId, false) only (no flag set)
 * EC-D: ship_gate_confirmed is reset to false on phase failure by runner.
 *
 * Codes:
 *   200 — gate resolved
 *   404 — run or phase not found
 *   409 — phase not awaiting ship gate
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRunsRepo, getRunRunner } from "@/lib/runs-runtime";

export const dynamic = "force-dynamic";

const BodySchema = z.object({
  confirmed: z.boolean(),
  prTitle: z.string().max(250).optional(),
});

interface RouteContext {
  params: Promise<{ runId: string; phaseId: string }>;
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { runId, phaseId } = await ctx.params;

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

  const { confirmed } = parsed.data;

  const repo = getRunsRepo();
  const runner = getRunRunner();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  const phases = await repo.listPhasesByRun(runId);
  const phase = phases.find((p) => p.id === phaseId);
  if (!phase) {
    return NextResponse.json({ error: "Phase not found" }, { status: 404 });
  }

  if (phase.status !== "awaiting_gate") {
    return NextResponse.json(
      {
        error: `Phase is not awaiting gate (status: ${phase.status})`,
        code: "not_awaiting_gate",
      },
      { status: 409 }
    );
  }

  if (phase.gateType !== "ship_confirmation") {
    return NextResponse.json(
      {
        error: `Phase gate type is not ship_confirmation (got: ${phase.gateType ?? "none"})`,
        code: "wrong_gate_type",
      },
      { status: 409 }
    );
  }

  // Confirm-ship contract (plan spec):
  // confirmed=true  → set ship_gate_confirmed=true in DB FIRST, then resolve gate
  // confirmed=false → resolve(false) only — don't set the flag
  if (confirmed) {
    await repo.setShipGateConfirmed(runId, true);
  }

  await runner.resolveGate(runId, phaseId, confirmed);

  // Record in audit log — fire-and-forget.
  // HIGH: log failures so audit loss is visible in server logs.
  void repo.recordSecurityEvent(runId, "ship_gate_attempted", {
    confirmed,
    phase_id: phaseId,
    pr_title: parsed.data.prTitle ?? null,
  }).catch((err) => {
    console.error("[AUDIT FAIL] recordSecurityEvent failed", {
      runId,
      eventType: "ship_gate_attempted",
      err: err instanceof Error ? err.message : String(err),
    });
  });

  const gateState = confirmed ? "ship_confirmed" : "ship_aborted";

  return NextResponse.json({ phaseId, gate: gateState });
}
