/**
 * POST /api/runs/[runId]/inject — inject an instruction (3.B-7)
 *
 * Body: { instruction: string } (max 2000 chars)
 *
 * Codes:
 *   202 — accepted
 *   404 — run not found
 *   409 — run not in active state
 *   413 — instruction too long
 *   429 — rate limit exceeded (max 20/run)
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getRunsRepo,
  getRunControlQueue,
  InjectTooLongError,
  InjectRateLimitError,
} from "@/lib/runs-runtime";

export const dynamic = "force-dynamic";

// MED #8: NUL-byte / control-character check.
// Matches chars 0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F.
// Tab (0x09), newline (0x0A), and carriage-return (0x0D) are permitted.
// Written as a function to avoid the ESLint no-control-regex rule.
function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31)) {
      return true;
    }
  }
  return false;
}

const BodySchema = z.object({
  instruction: z
    .string()
    .min(1, "instruction is required")
    .max(2000, "max 2000 chars")
    .refine((s) => !hasControlChars(s), "control characters not allowed"),
});

const ACTIVE_FOR_INJECT = new Set([
  "running",
  "planning",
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

  const repo = getRunsRepo();
  const control = getRunControlQueue();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  if (!ACTIVE_FOR_INJECT.has(run.status)) {
    return NextResponse.json(
      {
        error: `Run cannot receive injections in state: ${run.status}`,
        code: "not_active",
      },
      { status: 409 }
    );
  }

  let result: { accepted: boolean; queueDepth: number };
  try {
    result = control.inject(runId, parsed.data.instruction);
  } catch (err) {
    if (err instanceof InjectTooLongError) {
      return NextResponse.json(
        { error: err.message, code: "too_long" },
        { status: 413 }
      );
    }
    if (err instanceof InjectRateLimitError) {
      return NextResponse.json(
        { error: err.message, code: "rate_limited" },
        { status: 429 }
      );
    }
    throw err;
  }

  // Record in audit log — fire-and-forget (non-blocking).
  // HIGH: log failures so audit loss is visible in server logs.
  void repo.recordSecurityEvent(runId, "inject_submitted", {
    instruction_preview: parsed.data.instruction.slice(0, 120),
    instruction_length: parsed.data.instruction.length,
  }).catch((err) => {
    console.error("[AUDIT FAIL] recordSecurityEvent failed", {
      runId,
      eventType: "inject_submitted",
      err: err instanceof Error ? err.message : String(err),
    });
  });

  return NextResponse.json(
    { accepted: result.accepted, queueDepth: result.queueDepth },
    { status: 202 }
  );
}
