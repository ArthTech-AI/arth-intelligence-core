/**
 * POST /api/runs/[runId]/questions/[questionId]/answer — answer an elicitation question (3.B-10)
 *
 * Body: { answer: string | { choice: string } }
 * EC-F: Idempotent on question_id — second answer returns 200 with status="already_answered".
 *
 * Codes:
 *   200 — answered or already_answered
 *   404 — run or question not found
 *   409 — question not in answerable state
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRunsRepo, getRunRunner } from "@/lib/runs-runtime";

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
  answer: z.union([
    z
      .string()
      .min(1, "answer cannot be empty")
      .max(4000)
      .refine((s) => !hasControlChars(s), "control characters not allowed"),
    z.object({ choice: z.string().min(1) }),
  ]),
});

interface RouteContext {
  params: Promise<{ runId: string; questionId: string }>;
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { runId, questionId } = await ctx.params;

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

  // Normalize answer to string (choice answers are serialized as JSON string)
  const rawAnswer = parsed.data.answer;
  const answerStr =
    typeof rawAnswer === "string"
      ? rawAnswer
      : JSON.stringify(rawAnswer);

  const repo = getRunsRepo();
  const runner = getRunRunner();

  // Verify run exists
  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  // HIGH #2: IDOR guard — verify question belongs to THIS run before answering.
  // Without this check, POST /api/runs/run_A/questions/q_from_run_B/answer would
  // corrupt run_B's question state while never resolving run_A's elicitation.
  const question = await repo.getQuestion(questionId);
  if (!question || question.runId !== runId) {
    return NextResponse.json({ error: "Question not found" }, { status: 404 });
  }

  // Single write path: runner.answerQuestion persists via the repo AND resolves
  // the in-process elicitation/resumption promises. Answering the repo here
  // first made the runner's inner repo call return "already_answered", which
  // skipped the resolvers — the run froze in awaiting_user after a valid
  // answer (caught by e2e Scenario 7).
  let result: { status: "answered" | "already_answered" };
  try {
    result = await runner.answerQuestion(runId, questionId, answerStr);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("not found")) {
      return NextResponse.json({ error: "Question not found" }, { status: 404 });
    }
    throw err;
  }

  return NextResponse.json({ questionId, status: result.status });
}
