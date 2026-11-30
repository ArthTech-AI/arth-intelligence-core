/**
 * POST /api/runs/[runId]/ask-arth — meta-agent Q&A thread (3.B-15, DS-13)
 *
 * Body: { question: string, threadId?: string }
 *
 * Creates a new thread (or reuses existing) and invokes a Sonnet meta-agent with
 * read-only context from GET /api/runs/:id/context (shared helper, no HTTP roundtrip).
 *
 * System prompt: read-only meta-agent that can propose amendments via a tool.
 * Tool: propose_amendment(diff, rationale) — surfaces as a structured suggestion.
 *
 * v1 simplicity: synchronous (non-streaming) response. Streaming extension
 * (per-thread SSE channel GET /api/runs/:id/ask-arth/:threadId/stream) is a
 * Phase 4/5 follow-up task documented at the bottom of this file.
 *
 * Codes:
 *   201 — thread + response created
 *   404 — run not found
 *   503 — ANTHROPIC_API_KEY not set
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { getRunsRepo } from "@/lib/runs-runtime";
import { getDb } from "@/lib/db";
import {
  runAskArthThreads,
  runAskArthMessages,
  COMPLETED_STATUSES,
} from "@arth/engine";
import type { RunRow } from "@arth/engine";
import { eq } from "drizzle-orm";
import { promises as fs } from "node:fs";
import { getProjectById } from "@/lib/queries";
import { findPlanPath } from "@/lib/plan-paths";

export const dynamic = "force-dynamic";

const BodySchema = z.object({
  question: z.string().min(1, "question is required").max(4000),
  threadId: z.string().optional(),
});

const SYSTEM_PROMPT = `You are Arth's meta-agent helping a developer supervise an in-flight AI run.
You have READ-ONLY access to the plan, run state, phases, and recent activity.
You CANNOT take actions. You can ONLY answer questions and OPTIONALLY suggest plan amendments via the propose_amendment tool.
NEVER claim you can execute code, modify files, or perform any actions — you can only analyze and advise.
Keep answers concise and developer-focused. Reference specific phases, narration events, or plan sections when relevant.`;

const TOOLS: Anthropic.Tool[] = [
  {
    name: "propose_amendment",
    description:
      "Suggest a plan amendment. This generates a structured proposal that the user can accept or reject. Does NOT apply the amendment automatically.",
    input_schema: {
      type: "object" as const,
      properties: {
        diff: {
          type: "string",
          description: "Unified diff or full replacement markdown for the plan",
        },
        rationale: {
          type: "string",
          description: "Explanation of why this amendment is recommended",
        },
      },
      required: ["diff", "rationale"],
    },
  },
];

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { runId } = await ctx.params;

  if (!process.env["ANTHROPIC_API_KEY"]) {
    return NextResponse.json(
      { error: "ANTHROPIC_API_KEY not set", code: "missing_api_key" },
      { status: 503 }
    );
  }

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

  const { question, threadId: existingThreadId } = parsed.data;

  const repo = getRunsRepo();
  const db = getDb();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  // MED #11: reject ask-arth on terminal runs — they can't be amended anyway.
  // Use the canonical constant from @arth/engine (single source of truth).
  if ((COMPLETED_STATUSES as readonly string[]).includes(run.status)) {
    return NextResponse.json(
      { error: `Run is terminal (status: ${run.status})`, code: "run_terminal" },
      { status: 400 }
    );
  }

  // Resolve or create thread
  let threadId = existingThreadId;
  const now = new Date();

  if (!threadId) {
    threadId = `aat_${crypto.randomUUID().replace(/-/g, "")}`;
    await db.insert(runAskArthThreads).values({
      id: threadId,
      runId,
      createdAt: now,
    });
  } else {
    // Verify thread belongs to this run
    const thread = await db
      .select()
      .from(runAskArthThreads)
      .where(eq(runAskArthThreads.id, threadId))
      .limit(1);
    if (!thread[0] || thread[0].runId !== runId) {
      return NextResponse.json({ error: "Thread not found" }, { status: 404 });
    }
  }

  const messageId = `aam_${crypto.randomUUID().replace(/-/g, "")}`;

  // Persist user message
  await db.insert(runAskArthMessages).values({
    id: messageId,
    threadId,
    role: "user",
    content: question,
    createdAt: now,
  });

  // Build context bundle (shared helper — no HTTP roundtrip)
  const contextBundle = await _buildContextBundle(runId, run, repo, db);

  // Build conversation history for this thread (MED #11: capped at 50 messages)
  const history = await db
    .select()
    .from(runAskArthMessages)
    .where(eq(runAskArthMessages.threadId, threadId))
    .orderBy(runAskArthMessages.createdAt)
    .limit(50);

  const messages: Anthropic.MessageParam[] = history.map((m) => ({
    role: m.role as "user" | "assistant",
    content: m.content,
  }));

  // Invoke Sonnet meta-agent (synchronous v1)
  const client = new Anthropic();
  let assistantContent = "";
  const toolCallResults: Record<string, unknown>[] = [];

  try {
    const response = await client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 2048,
      system:
        SYSTEM_PROMPT +
        "\n\n## Current Run Context\n\n" +
        contextBundle,
      tools: TOOLS,
      messages,
    });

    // Extract text and tool use blocks
    for (const block of response.content) {
      if (block.type === "text") {
        assistantContent += block.text;
      } else if (block.type === "tool_use") {
        toolCallResults.push({
          id: block.id,
          name: block.name,
          input: block.input,
        });
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `Meta-agent error: ${msg}` },
      { status: 500 }
    );
  }

  // Persist assistant message
  const assistantMsgId = `aam_${crypto.randomUUID().replace(/-/g, "")}`;
  await db.insert(runAskArthMessages).values({
    id: assistantMsgId,
    threadId,
    role: "assistant",
    content: assistantContent,
    toolCalls: toolCallResults.length > 0 ? toolCallResults : undefined,
    createdAt: new Date(),
  });

  return NextResponse.json(
    {
      threadId,
      messageId: assistantMsgId,
      content: assistantContent,
      proposedAmendments: toolCallResults
        .filter((t) => t["name"] === "propose_amendment")
        .map((t) => t["input"]),
    },
    { status: 201 }
  );
}

// ─── Context bundle helper ────────────────────────────────────────────────────
// Shared with GET /api/runs/:id/context. Kept here to avoid HTTP self-call.

async function _buildContextBundle(
  runId: string,
  run: RunRow,
  repo: ReturnType<typeof getRunsRepo>,
  _db: ReturnType<typeof getDb>
): Promise<string> {
  const PLAN_MAX = 10 * 1024; // 10KB for context bundle (smaller than API endpoint)
  const NARRATION_LIMIT = 30;

  const [phases, narration] = await Promise.all([
    repo.listPhasesByRun(runId),
    repo.listNarrationFromSeq(runId, 0, NARRATION_LIMIT),
  ]);

  // Plan markdown — HIGH #3: assertSafePlanPath prevents path traversal.
  let planMd = "(plan not available)";
  try {
    const project = await getProjectById(run.projectId);
    if (project?.path) {
      const options = run.options as Record<string, unknown>;
      const featureName =
        (options["feature_name"] as string | undefined) ??
        run.goal
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 60);
      // Searches project-local then ~/.claude/plans — caught below as non-fatal.
      const planPath = await findPlanPath(project.path, featureName);
      if (planPath) {
        const raw = await fs.readFile(planPath, "utf-8");
        planMd = Buffer.byteLength(raw, "utf-8") > PLAN_MAX
          ? raw.slice(0, PLAN_MAX) + "\n[truncated]"
          : raw;
      }
    }
  } catch {
    // non-fatal — context bundle still useful without plan
  }

  const runSummary = `Run ID: ${run.id}
Goal: ${run.goal}
Status: ${run.status}
Current Phase: ${run.currentPhaseId ?? "none"}
Created: ${run.createdAt?.toISOString() ?? "unknown"}`;

  const phasesSummary = phases
    .map((p) => `  - ${p.phase} (${p.status}) idx=${p.phaseIdx}`)
    .join("\n");

  const narrationSummary = narration
    .slice(-20) // last 20
    .map((n) => `  [${n.kind}] ${JSON.stringify(n.payload).slice(0, 200)}`)
    .join("\n");

  return [
    "## Plan\n```markdown\n" + planMd + "\n```",
    "## Run State\n" + runSummary,
    "## Phases\n" + (phasesSummary || "  (none yet)"),
    "## Recent Activity (last 20)\n" + (narrationSummary || "  (none)"),
  ].join("\n\n");
}

/*
 * FUTURE EXTENSION (Phase 4/5):
 * Streaming SSE response via GET /api/runs/[runId]/ask-arth/[threadId]/stream
 *
 * When implemented:
 *   - POST returns immediately with { threadId, messageId, status: "streaming" }
 *   - Client subscribes to GET ..../stream for the SSE delta stream
 *   - Engine uses client.messages.stream() instead of messages.create()
 *   - Each text_delta chunk is sent as: event: message.delta, data: { text }
 *   - Tool use blocks sent as: event: tool_use, data: { name, input }
 *   - Stream closes with: event: message.stop, data: { messageId }
 *
 * This was deferred for v1 to keep scope tight per the Phase 3 plan spec.
 */
