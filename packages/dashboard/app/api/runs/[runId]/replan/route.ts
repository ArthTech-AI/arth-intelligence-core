/**
 * POST /api/runs/[runId]/replan — cancel current run and create a new one (3.B-9)
 *
 * Body: { direction: string } — the new goal/direction for the replanned run
 *
 * Codes:
 *   201 — new run created
 *   404 — run not found
 *   409 — run already terminal (cannot replan a completed/cancelled run)
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import crypto from "node:crypto";
import {
  getRunsRepo,
  getRunRunner,
  ConcurrentRunError,
  MissingApiKeyError,
  ClaudeAgentSdkMissingError,
  localRunSdkReady,
  CLAUDE_AGENT_SDK_INSTALL_COMMAND,
} from "@/lib/runs-runtime";
import { getInstalledBundles } from "@arth/engine";
import { getProjectById } from "@/lib/queries";

export const dynamic = "force-dynamic";

const BodySchema = z.object({
  direction: z.string().min(1, "direction is required").max(8000),
});

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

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

  const { direction } = parsed.data;

  const repo = getRunsRepo();
  const runner = getRunRunner();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  if (TERMINAL_STATUSES.has(run.status)) {
    return NextResponse.json(
      {
        error: `Cannot replan a run in terminal state: ${run.status}`,
        code: "already_terminal",
      },
      { status: 409 }
    );
  }

  // The Claude Agent SDK is optional: check BEFORE cancelling, so a missing SDK
  // never costs the user their current run.
  if (!(await localRunSdkReady())) {
    return sdkMissingResponse();
  }

  // Cancel the current run (preserves completed phase rows — not deleted)
  runner.cancelRun(runId);
  await repo.updateRunStatus(runId, "cancelled", { endedAt: new Date() });

  // Look up project for cwd
  const project = await getProjectById(run.projectId);

  // Create the new replanned run
  const newRunId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const prevOptions = run.options as Record<string, unknown>;

  let createResult: Awaited<ReturnType<typeof repo.createRun>>;
  try {
    createResult = await repo.createRun({
      id: newRunId,
      projectId: run.projectId,
      goal: direction,
      status: "queued",
      replannedFrom: runId,
      options: {
        ...prevOptions,
        replanned_from_goal: run.goal,
      },
    });
  } catch (err) {
    if (err instanceof ConcurrentRunError) {
      return NextResponse.json(
        { error: "Another active run exists for this project", code: "concurrent_run" },
        { status: 409 }
      );
    }
    throw err;
  }

  // Shouldn't be an existing-key return without an idempotency key, but guard anyway
  if ("existing" in createResult) {
    return NextResponse.json(
      { newRunId: createResult.existing.id, replannedFrom: runId },
      { status: 201 }
    );
  }

  // Discover installed bundles
  let bundles: Awaited<ReturnType<typeof getInstalledBundles>> = [];
  try {
    bundles = await getInstalledBundles();
  } catch {
    // non-fatal
  }

  // Start new run
  try {
    await runner.startRun({
      runId: newRunId,
      projectId: run.projectId,
      goal: direction,
      cwd: project?.path ?? process.cwd(),
      bundles,
      phaseFlags: (prevOptions["phaseFlags"] as Record<string, string[]>) ?? undefined,
    });
  } catch (err) {
    if (err instanceof MissingApiKeyError) {
      return NextResponse.json(
        { error: err.message, code: "missing_api_key" },
        { status: 503 }
      );
    }
    if (err instanceof ClaudeAgentSdkMissingError) {
      return sdkMissingResponse(err);
    }
    throw err;
  }

  return NextResponse.json(
    { newRunId, replannedFrom: runId },
    { status: 201 }
  );
}

/** 424: the optional Claude Agent SDK is not installed. Body carries the ONE install command. */
function sdkMissingResponse(err?: unknown): NextResponse {
  const message =
    err instanceof ClaudeAgentSdkMissingError ? err.message : new ClaudeAgentSdkMissingError().message;
  return NextResponse.json(
    { error: message, code: "claude_agent_sdk_missing", install: CLAUDE_AGENT_SDK_INSTALL_COMMAND },
    { status: 424 }
  );
}
