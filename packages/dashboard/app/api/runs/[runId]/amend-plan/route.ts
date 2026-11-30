/**
 * POST /api/runs/[runId]/amend-plan — amend plan in place (3.B-13, DS-14)
 *
 * Body: { markdown_diff: string } OR { markdown_full: string }
 *   markdown_diff — apply a simple text-replace diff to the current plan
 *   markdown_full — replace plan content entirely
 *
 * Steps:
 *   1. Read current plan from .claude/plans/{feature}.md
 *   2. Apply diff or replace content
 *   3. Recompute scope_hash (first M-line hash where M = non-blank, non-heading lines)
 *   4. Write new content to plan file
 *   5. Emit run.plan.amended event on bus
 *   6. Identify affected_phases heuristically (mentions in diff)
 *
 * Returns: { scope_hash_before, scope_hash_after, affected_phases }
 *
 * Codes:
 *   200 — amended
 *   404 — run not found
 *   409 — run is terminal
 *   422 — invalid markdown / plan file not found
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { promises as fs } from "node:fs";
import crypto from "node:crypto";
import { getRunsRepo, getRunEventBus } from "@/lib/runs-runtime";
import { getProjectById } from "@/lib/queries";
import { assertSafePlanPath, findPlanPath } from "@/lib/plan-paths";

export const dynamic = "force-dynamic";

const BodySchema = z.union([
  z.object({
    markdown_diff: z.string().min(1).max(1_000_000),
    markdown_full: z.undefined().optional(),
  }),
  z.object({
    markdown_full: z.string().min(1).max(1_000_000),
    markdown_diff: z.undefined().optional(),
  }),
]);

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

// Phases that can be mentioned in a diff
const KNOWN_PHASES = ["planning", "implement", "qa", "review_pr", "review-pr", "ship"];

/**
 * Compute a scope hash from the first N meaningful content lines of a markdown document.
 * "Meaningful" = non-blank and not a heading (does not start with #).
 * Returns hex digest of SHA-256 of those lines joined with newline.
 */
function computeScopeHash(markdown: string): string {
  const lines = markdown.split("\n");
  const meaningful = lines.filter((l) => l.trim() && !l.trim().startsWith("#"));
  const content = meaningful.join("\n");
  return crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/**
 * Apply a simple line-level diff to the current content.
 * Supports --- old +++ new unified diff blocks, or falls back to appending the diff.
 * For v1 simplicity: replace any matching substring found in the diff's "-" lines
 * with the "+" lines. If no exact match found, append diff as a note.
 */
function applyDiff(current: string, diff: string): string {
  // Try to parse simple unified diff: lines starting with "-" removed, "+" added
  const diffLines = diff.split("\n");
  const removals: string[] = [];
  const additions: string[] = [];

  for (const line of diffLines) {
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) continue;
    if (line.startsWith("-")) removals.push(line.slice(1));
    else if (line.startsWith("+")) additions.push(line.slice(1));
  }

  if (removals.length === 0 && additions.length === 0) {
    // No diff markers — append as an amendment note
    return `${current}\n\n<!-- Amendment applied -->\n${diff}`;
  }

  let result = current;
  const removeBlock = removals.join("\n");
  const addBlock = additions.join("\n");

  if (removeBlock && result.includes(removeBlock)) {
    result = result.replace(removeBlock, addBlock);
  } else {
    // Could not find the removal block exactly — append addition as note
    result = `${result}\n\n<!-- Amendment note -->\n${addBlock}`;
  }

  return result;
}

/**
 * Heuristically determine which phases are mentioned in a diff string.
 */
function detectAffectedPhases(diff: string): string[] {
  const lower = diff.toLowerCase();
  return KNOWN_PHASES.filter((p) => lower.includes(p.replace("_", "-")) || lower.includes(p));
}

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
      { error: "Invalid request body — provide either markdown_diff or markdown_full", details: parsed.error.flatten() },
      { status: 422 }
    );
  }

  const repo = getRunsRepo();
  const bus = getRunEventBus();

  const run = await repo.getRun(runId);
  if (!run) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  if (TERMINAL_STATUSES.has(run.status)) {
    return NextResponse.json(
      {
        error: `Cannot amend plan for a run in terminal state: ${run.status}`,
        code: "terminal",
      },
      { status: 409 }
    );
  }

  // Resolve the plan file path
  const project = await getProjectById(run.projectId);
  if (!project?.path) {
    return NextResponse.json({ error: "Project path not found" }, { status: 422 });
  }

  // Derive feature name from run options or goal
  const options = run.options as Record<string, unknown>;
  const featureName =
    (options["feature_name"] as string | undefined) ??
    // Slugify the goal as a fallback
    run.goal
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60);

  // Write target: project-local path (assertSafePlanPath prevents traversal on writes).
  let writePath: string;
  try {
    writePath = assertSafePlanPath(project.path, featureName);
  } catch (err) {
    const code = err instanceof Error ? err.message : "invalid_feature_name";
    return NextResponse.json({ code, error: "Invalid plan path" }, { status: 422 });
  }

  // Read current plan for diff base: search project-local first, then ~/.claude/plans.
  let readPath: string | null;
  try {
    readPath = await findPlanPath(project.path, featureName);
  } catch (err) {
    const code = err instanceof Error ? err.message : "invalid_feature_name";
    return NextResponse.json({ code, error: "Invalid plan path" }, { status: 422 });
  }

  let currentContent: string;
  if (!readPath) {
    // DS-7: do NOT leak the resolved path — return code only.
    return NextResponse.json(
      { code: "plan_not_found" },
      { status: 422 }
    );
  }
  try {
    currentContent = await fs.readFile(readPath, "utf-8");
  } catch (err) {
    const fsCode = (err as NodeJS.ErrnoException).code;
    if (fsCode === "ENOENT") {
      // DS-7: do NOT leak the resolved path — return code only.
      return NextResponse.json(
        { code: "plan_not_found" },
        { status: 422 }
      );
    }
    throw err;
  }

  // Use writePath (project-local) for all writes — this is the canonical plan location.
  const planPath = writePath;

  const scopeHashBefore = computeScopeHash(currentContent);

  // Apply the amendment
  let newContent: string;
  const body = parsed.data;

  if ("markdown_full" in body && body.markdown_full) {
    newContent = body.markdown_full;
  } else if ("markdown_diff" in body && body.markdown_diff) {
    newContent = applyDiff(currentContent, body.markdown_diff);
  } else {
    return NextResponse.json({ error: "No content to apply" }, { status: 422 });
  }

  const scopeHashAfter = computeScopeHash(newContent);

  // Write new content
  try {
    await fs.writeFile(planPath, newContent, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Failed to write plan: ${msg}` }, { status: 500 });
  }

  // Detect affected phases
  const diffContent = "markdown_diff" in body && body.markdown_diff ? body.markdown_diff : "";
  const affectedPhases =
    diffContent ? detectAffectedPhases(diffContent) : KNOWN_PHASES.slice();

  // Emit run.plan.amended event
  bus.publish({
    type: "run.plan.amended",
    runId,
    scopeHashBefore,
    scopeHashAfter,
    affectedPhases,
    diffSummary: diffContent
      ? `${diffContent.split("\n").length} lines changed`
      : "full plan replaced",
  });

  return NextResponse.json({
    scope_hash_before: scopeHashBefore,
    scope_hash_after: scopeHashAfter,
    affected_phases: affectedPhases,
  });
}
