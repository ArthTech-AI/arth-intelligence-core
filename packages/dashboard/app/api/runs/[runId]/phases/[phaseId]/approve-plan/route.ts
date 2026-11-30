/**
 * POST /api/runs/[runId]/phases/[phaseId]/approve-plan — approve or reject the plan (3.B-11)
 *
 * Body: { approved: boolean, edits?: string, flags?: Record<string, string[]> }
 *
 * Codes:
 *   200 — gate resolved
 *   404 — run or phase not found
 *   409 — phase not awaiting gate
 *   422 — unknown or conflicting flags (#87)
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRunsRepo, getRunRunner } from "@/lib/runs-runtime";

export const dynamic = "force-dynamic";

const BodySchema = z.object({
  approved: z.boolean(),
  edits: z.string().max(8000).optional(),
  // #87: per-phase flag selections from FlagPicker
  flags: z.record(z.string(), z.array(z.string())).optional(),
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

  const { approved, flags } = parsed.data;

  const repo = getRunsRepo();
  const runner = getRunRunner();

  // #87: validate flags via FlagRegistry — 422 on unknown/conflicting
  if (flags && Object.keys(flags).length > 0) {
    const registry = runner.getFlagRegistry();
    const unknownFlags: string[] = [];
    const conflictingFlags: string[] = [];
    for (const [phase, phaseFlags] of Object.entries(flags)) {
      const result = registry.validate(phase, phaseFlags);
      if (!result.ok) {
        unknownFlags.push(...result.unknown);
        conflictingFlags.push(...result.conflicting);
      }
    }
    if (unknownFlags.length > 0 || conflictingFlags.length > 0) {
      return NextResponse.json(
        {
          error: "Unknown or conflicting flags",
          code: "unknown_flags",
          flags: [...new Set([...unknownFlags, ...conflictingFlags])],
        },
        { status: 422 }
      );
    }
  }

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
        error: `Phase is not awaiting gate approval (status: ${phase.status})`,
        code: "not_awaiting_gate",
      },
      { status: 409 }
    );
  }

  if (phase.gateType !== "plan_approval") {
    return NextResponse.json(
      {
        error: `Phase gate type is not plan_approval (got: ${phase.gateType ?? "none"})`,
        code: "wrong_gate_type",
      },
      { status: 409 }
    );
  }

  // Resolve the gate promise in the runner — pass validated flags (#87)
  await runner.resolveGate(runId, phaseId, approved, flags);

  const gateState = approved ? "plan_approved" : "plan_rejected";

  return NextResponse.json({ phaseId, gate: gateState });
}
