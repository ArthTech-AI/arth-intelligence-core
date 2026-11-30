/**
 * POST /api/projects/[projectId]/runs — create a new run (3.B-1)
 * GET  /api/projects/[projectId]/runs — list runs for a project (3.B-2)
 *
 * Error codes:
 *   201 — run queued
 *   400 — missing/invalid body fields
 *   404 — project not found
 *   409 — active run already exists (EC-7 / ConcurrentRunError)
 *   422 — invalid flags
 *   503 — ANTHROPIC_API_KEY missing
 *
 * Idempotency-Key header REQUIRED for POST (API contract).
 * TOCTOU: concurrent-run 23505 from the partial unique index → 409.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import crypto from "node:crypto";
import { getProjectById } from "@/lib/queries";
import {
  getRunsRepo,
  getRunRunner,
  ConcurrentRunError,
  MissingApiKeyError,
  ClaudeAgentSdkMissingError,
  localRunSdkReady,
  CLAUDE_AGENT_SDK_INSTALL_COMMAND,
} from "@/lib/runs-runtime";
import type { RunStatus } from "@arth/engine";
import { getInstalledBundles, ACTIVE_STATUSES, COMPLETED_STATUSES } from "@arth/engine";

export const dynamic = "force-dynamic";

// ─── Zod schemas ──────────────────────────────────────────────────────────────

const PhaseFlagsSchema = z.record(
  z.enum(["planning", "implement", "qa", "review_pr", "ship"]),
  z.array(z.string())
).optional();

const PostBodySchema = z.object({
  goal: z.string()
    .max(8000, "goal max 8000 chars")
    .refine((s) => s.trim().length > 0, "goal must be non-empty (whitespace-only rejected)"),
  options: z
    .object({
      skipQa: z.boolean().optional(),
      autoApprovePlan: z.boolean().optional(),
      harness: z.enum(["claude-code"]).optional(),
      phaseFlags: PhaseFlagsSchema,
    })
    .optional(),
});

const GetQuerySchema = z.object({
  status: z.enum(["active", "completed", "all"]).default("all"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

// ─── POST — create run ────────────────────────────────────────────────────────

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { projectId } = await ctx.params;

  // Validate idempotency key header (required per API contract)
  const idempotencyKey = req.headers.get("Idempotency-Key");
  if (!idempotencyKey) {
    return NextResponse.json(
      { error: "Idempotency-Key header is required" },
      { status: 400 }
    );
  }

  // Parse + validate body
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = PostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { goal, options = {} } = parsed.data;

  // Verify project exists
  const project = await getProjectById(projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  // The Claude Agent SDK is optional (not in the core image). Refuse BEFORE any run
  // row exists, so a missing SDK never leaves a queued run that blocks the next try.
  if (!(await localRunSdkReady())) {
    return sdkMissingResponse();
  }

  const repo = getRunsRepo();
  const runner = getRunRunner();

  // Generate ULID-style run ID
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

  // Create run row (handles concurrent-run and idempotency collisions)
  let createResult: Awaited<ReturnType<typeof repo.createRun>>;
  try {
    createResult = await repo.createRun(
      {
        id: runId,
        projectId,
        goal,
        status: "queued",
        options: {
          skipQa: options.skipQa ?? false,
          autoApprovePlan: options.autoApprovePlan ?? false,
          harness: options.harness ?? "claude-code",
          phaseFlags: options.phaseFlags ?? {},
        },
      },
      idempotencyKey
    );
  } catch (err) {
    if (err instanceof ConcurrentRunError) {
      return NextResponse.json(
        { error: "A run is already active for this project", code: "concurrent_run" },
        { status: 409 }
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }

  // Idempotent return — same key already created a run
  if ("existing" in createResult) {
    const existing = createResult.existing;
    return NextResponse.json(
      { runId: existing.id, status: existing.status, idempotent: true },
      { status: 201 }
    );
  }

  // Discover installed bundles for the runner (Phase 0 contract)
  let bundles: Awaited<ReturnType<typeof getInstalledBundles>> = [];
  try {
    bundles = await getInstalledBundles();
  } catch {
    // Non-fatal — runner will surface missing-bundle error during preflight
  }

  // Start the run asynchronously (phases execute in background)
  try {
    await runner.startRun({
      runId,
      projectId,
      goal,
      cwd: project.path ?? process.cwd(),
      bundles,
      phaseFlags: options.phaseFlags as Record<string, string[]> | undefined,
      skipQa: options.skipQa,
      autoApprovePlan: options.autoApprovePlan,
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
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }

  return NextResponse.json({ runId, status: "queued" }, { status: 201 });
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


// ─── GET — list runs ──────────────────────────────────────────────────────────

export async function GET(req: NextRequest, ctx: RouteContext) {
  const { projectId } = await ctx.params;

  const queryParsed = GetQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams.entries())
  );
  if (!queryParsed.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", details: queryParsed.error.flatten() },
      { status: 400 }
    );
  }

  const { status, limit } = queryParsed.data;

  // Verify project exists
  const project = await getProjectById(projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const repo = getRunsRepo();

  const statuses: RunStatus[] | undefined =
    status === "active"
      ? [...ACTIVE_STATUSES]
      : status === "completed"
      ? [...COMPLETED_STATUSES]
      : undefined;

  const runsList = await repo.listRunsByProject(projectId, statuses, limit);

  return NextResponse.json({ runs: runsList });
}
