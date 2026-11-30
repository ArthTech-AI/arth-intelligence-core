/**
 * POST /api/runs/[runId]/extra-check — spawn an ad-hoc auxiliary agent (3.B-16, DS-15)
 *
 * Body: { kind: 'design-critique' | 'completion-verifier' | 'kb-lookup' | 'explore-light' | 'redteam-now' }
 *
 * HIGH #5: v1 returns 501 Not Implemented — actual agent spawning is v1.1 (Phase 5).
 * Returning a zombie "started" event was misleading; 501 + stub:true is honest.
 *
 * Returns: { taskId, kind, stub: true, status: 'not_implemented_v1' }
 *
 * Codes:
 *   501 — not implemented (stub)
 *   400 — invalid kind
 *   404 — run not found
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import crypto from "node:crypto";
import { getRunsRepo } from "@/lib/runs-runtime";

export const dynamic = "force-dynamic";

const VALID_KINDS = [
  "design-critique",
  "completion-verifier",
  "kb-lookup",
  "explore-light",
  "redteam-now",
] as const;

const BodySchema = z.object({
  kind: z.enum(VALID_KINDS),
});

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
      {
        error: `Invalid kind. Must be one of: ${VALID_KINDS.join(", ")}`,
        details: parsed.error.flatten(),
      },
      { status: 400 }
    );
  }

  const { kind } = parsed.data;

  const repo = getRunsRepo();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  const taskId = `ect_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

  // HIGH #5: 501 Not Implemented — ad-hoc agent spawning is a v1.1 feature (Phase 5).
  // Do NOT emit a zombie "started" narration that never completes.
  // The UI must check stub:true and display "queued for future work" messaging.
  return NextResponse.json(
    {
      code: "not_implemented_v1",
      message:
        "Extra-check ad-hoc agent spawning is a v1.1 feature. The UI will indicate this is queued for future work.",
      taskId,
      kind,
      stub: true,
    },
    { status: 501 }
  );

  /*
   * PHASE 5 AGENT SPAWNING TODO (v1.1):
   * Replace the 501 above with actual agent invocation:
   *
   * switch (kind) {
   *   case "design-critique":
   *     await spawnDesignCritiqueAgent(runId, taskId, contextBundle);
   *     break;
   *   case "completion-verifier":
   *     await spawnCompletionVerifier(runId, taskId, contextBundle);
   *     break;
   *   case "kb-lookup":
   *     await spawnKbLookupAgent(runId, taskId, contextBundle);
   *     break;
   *   case "explore-light":
   *     await spawnExploreLightAgent(runId, taskId, contextBundle);
   *     break;
   *   case "redteam-now":
   *     await spawnRedteamAgent(runId, taskId, contextBundle);
   *     break;
   * }
   *
   * Each spawner: runs SDK in background, streams findings as run.narration
   * kind='auxiliary' events with severity tags (CRITICAL/HIGH/MEDIUM/LOW).
   */
}
