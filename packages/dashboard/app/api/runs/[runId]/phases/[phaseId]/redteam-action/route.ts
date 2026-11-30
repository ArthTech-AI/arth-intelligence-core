/**
 * POST /api/runs/[runId]/phases/[phaseId]/redteam-action — resolve red-team verdict gate
 *
 * Query string: ?action=fix_all | override | abort
 * Body: { findings_acknowledged?: string[] }
 *
 * Codes:
 *   200 — action accepted
 *   400 — invalid action
 *   404 — run or phase not found
 *   409 — phase not in requested gate state
 *   422 — cannot override CRITICAL findings
 *
 * Phase 4 implementation note:
 *   - runner.resolveRedteamGate is not yet in the engine (Phase 5 adds it).
 *   - For fix_all/override we directly update phase status + emit resync.
 *   - override with CRITICAL findings is rejected client-side (criticalOpen > 0 guard);
 *     server-side severity enforcement requires a findings table (Phase 5 TODO).
 *   - For abort we call runner.cancelRun + compareAndSetRunStatus.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRunsRepo, getRunRunner, getRunEventBus } from "@/lib/runs-runtime";

export const dynamic = "force-dynamic";

const VALID_ACTIONS = ["fix_all", "override", "abort"] as const;
type RedTeamAction = (typeof VALID_ACTIONS)[number];

const BodySchema = z.object({
  /**
   * IDs of findings the reviewer is explicitly overriding.
   * MUST NOT include CRITICAL findings — server returns 422 if they do.
   * (Phase 5 adds severity lookup; for now severities are not stored server-side.)
   */
  findings_acknowledged: z.array(z.string()).optional(),
});

interface RouteContext {
  params: Promise<{ runId: string; phaseId: string }>;
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { runId, phaseId } = await ctx.params;

  // Validate action query parameter
  const actionParam = req.nextUrl.searchParams.get("action");
  if (!actionParam || !(VALID_ACTIONS as readonly string[]).includes(actionParam)) {
    return NextResponse.json(
      {
        error: `Invalid action. Must be one of: ${VALID_ACTIONS.join(", ")}`,
        code: "invalid_action",
      },
      { status: 400 }
    );
  }
  const action = actionParam as RedTeamAction;

  // Parse body (optional for abort, required shape for override)
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    rawBody = {};
  }

  const parsed = BodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { findings_acknowledged } = parsed.data;

  const repo = getRunsRepo();
  const runner = getRunRunner();

  // Verify run exists
  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  // Verify phase exists and belongs to this run
  const phases = await repo.listPhasesByRun(runId);
  const phase = phases.find((p) => p.id === phaseId);
  if (!phase) {
    return NextResponse.json({ error: "Phase not found" }, { status: 404 });
  }

  // Verify gate type is redteam_verdict
  if (phase.gateType !== "redteam_verdict") {
    return NextResponse.json(
      {
        error: `Phase gate type is not redteam_verdict (got: ${phase.gateType ?? "none"})`,
        code: "wrong_gate_type",
      },
      { status: 409 }
    );
  }

  // Verify the gate is in a state we can act on (awaiting_gate = waiting for user action)
  if (phase.status !== "awaiting_gate") {
    return NextResponse.json(
      {
        error: `Phase is not awaiting gate (status: ${phase.status})`,
        code: "gate_not_requested",
      },
      { status: 409 }
    );
  }

  // For override: cannot include CRITICAL findings in acknowledged list.
  // Phase 5 TODO: once findings are stored server-side, look up severities and
  // reject any acknowledged IDs whose severity === "CRITICAL".
  // For now, the client enforces this (criticalOpen > 0 disables the override button).
  // If client incorrectly sends override with acknowledged IDs prefixed "CRITICAL:"
  // we reject as a forward-compat guard.
  if (action === "override" && findings_acknowledged) {
    const hasCritical = findings_acknowledged.some((id) =>
      id.startsWith("CRITICAL:") || id.startsWith("critical:")
    );
    if (hasCritical) {
      return NextResponse.json(
        {
          error: "Cannot override CRITICAL findings. Resolve them before overriding.",
          code: "cannot_override_critical",
        },
        { status: 422 }
      );
    }
  }

  const bus = getRunEventBus();

  if (action === "abort") {
    // Cancel the run via runner, then CAS to cancelled
    runner.cancelRun(runId);
    const cas = await repo.compareAndSetRunStatus(
      runId,
      ["running", "planning", "paused", "awaiting_user", "awaiting_gate"],
      "cancelled"
    );
    if (!cas) {
      return NextResponse.json(
        { error: "Run is already in a terminal state", code: "run_terminal" },
        { status: 409 }
      );
    }
    // Emit resync so clients refetch run state
    bus.publish({
      type: "resync",
      runId,
      scope: "run",
      currentSeq: bus.currentSeq(runId),
    } as Parameters<typeof bus.publish>[0]);
    return NextResponse.json({ phase_id: phaseId, action, status: "ok" });
  }

  // Record override in audit log — fire-and-forget.
  // HIGH: log failures so audit loss is visible in server logs.
  if (action === "override") {
    void repo.recordSecurityEvent(runId, "override_accepted", {
      phase_id: phaseId,
      findings_acknowledged: findings_acknowledged ?? [],
    }).catch((err) => {
      console.error("[AUDIT FAIL] recordSecurityEvent failed", {
        runId,
        eventType: "override_accepted",
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // fix_all or override: use runner.resolveRedteamGate if available (Phase 5+),
  // otherwise fall back to direct phase update + resync.
  const runnerAny = runner as unknown as Record<string, unknown>;
  if (typeof runnerAny["resolveRedteamGate"] === "function") {
    await (runnerAny["resolveRedteamGate"] as (runId: string, phaseId: string, opts: { decision: string; acknowledged?: string[] }) => Promise<void>)(
      runId,
      phaseId,
      { decision: action, acknowledged: findings_acknowledged }
    );
  } else {
    // Phase 4 pragmatic path: transition gate directly, runner picks up via resync
    const gateState = action === "fix_all" ? "fix_requested" : "overridden";
    await repo.updatePhaseStatus(phaseId, "completed", {
      gateState,
    } as Parameters<typeof repo.updatePhaseStatus>[2]);

    // Emit resync so all connected clients refetch phase/gate state
    bus.publish({
      type: "resync",
      runId,
      scope: "run",
      currentSeq: bus.currentSeq(runId),
    } as Parameters<typeof bus.publish>[0]);
  }

  return NextResponse.json({ phase_id: phaseId, action, status: "ok" });
}
