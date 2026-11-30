/**
 * plan-paths.ts — safe plan file path resolution helper.
 *
 * Prevents path-traversal attacks on plan file reads/writes (HIGH #3).
 * Used by amend-plan, context, and ask-arth routes.
 *
 * Write side:  assertSafePlanPath() — constrains to project-local
 * Read side:   findPlanPath()       — searches project-local then ~/.claude/plans/
 *              (handles toolkit /planning suffix naming, e.g. "my-feature-majestic-toast.md")
 */

import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";

/**
 * Validate featureName and resolve the plan path, asserting containment within
 * the project directory. Throws on invalid name or traversal attempt.
 *
 * @param projectPath - Absolute path to the project root.
 * @param featureName - Slug derived from run options or goal.
 * @returns Resolved absolute path to the plan file.
 *
 * @throws Error("invalid_feature_name") — if featureName contains path separators or
 *   doesn't match the allowed slug pattern.
 * @throws Error("path_traversal_blocked") — if resolved path escapes project dir.
 */
export function assertSafePlanPath(projectPath: string, featureName: string): string {
  // Validate: only lowercase alphanumeric and hyphens, 1-60 chars, must start with alphanum.
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(featureName)) {
    throw new Error("invalid_feature_name");
  }

  const planPath = path.join(projectPath, ".claude", "plans", `${featureName}.md`);
  const resolvedProject = path.resolve(projectPath);
  const resolvedPlan = path.resolve(planPath);

  // Assert the resolved plan path is inside the project directory.
  if (!resolvedPlan.startsWith(resolvedProject + path.sep)) {
    throw new Error("path_traversal_blocked");
  }

  return resolvedPlan;
}

// ─── Read-side helper (supports ~/.claude/plans fallback) ─────────────────────

/**
 * Resolve a plan file for READ operations. Searches in order:
 *   1. {projectPath}/.claude/plans/{featureName}.md  (project-local — preferred)
 *   2. {HOME}/.claude/plans/{featureName}.md          (exact global match)
 *   3. {HOME}/.claude/plans/*{featureName}*.md        (glob — toolkit suffix names)
 *   4. {HOME}/.claude/plans/*-{firstWord}*.md         (loose first-word glob)
 *
 * When multiple glob matches exist, the most recently modified file wins.
 *
 * Path-traversal containment: every candidate is resolved and must sit under
 * {projectPath} OR under {HOME}/.claude/plans/ exactly. Anything else throws
 * Error("path_traversal_blocked").
 *
 * @param projectPath - Absolute path to the project root.
 * @param featureName - Slug derived from run options or goal.
 * @returns Resolved absolute path if a readable file exists, otherwise null.
 *
 * @throws Error("invalid_feature_name") — if featureName doesn't match slug pattern.
 * @throws Error("path_traversal_blocked") — if a resolved path escapes allowed roots.
 */
export async function findPlanPath(
  projectPath: string,
  featureName: string
): Promise<string | null> {
  // Validate: only lowercase alphanumeric and hyphens, 1-60 chars.
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(featureName)) {
    throw new Error("invalid_feature_name");
  }

  const resolvedProject = path.resolve(projectPath);
  const homeDir = os.homedir();
  const globalPlansDir = path.join(homeDir, ".claude", "plans");

  /**
   * Safety check: a resolved candidate must sit under resolvedProject
   * OR under globalPlansDir (with trailing sep to prevent prefix tricks).
   */
  function assertAllowedRoot(resolved: string): void {
    const underProject =
      resolved === resolvedProject ||
      resolved.startsWith(resolvedProject + path.sep);
    const underGlobal =
      resolved === globalPlansDir ||
      resolved.startsWith(globalPlansDir + path.sep);
    if (!underProject && !underGlobal) {
      throw new Error("path_traversal_blocked");
    }
  }

  // 1. Project-local exact match
  const localPath = path.resolve(path.join(projectPath, ".claude", "plans", `${featureName}.md`));
  assertAllowedRoot(localPath);
  if (await _isReadableFile(localPath)) return localPath;

  // 2. Global exact match
  const globalExact = path.resolve(path.join(globalPlansDir, `${featureName}.md`));
  assertAllowedRoot(globalExact);
  if (await _isReadableFile(globalExact)) return globalExact;

  // 3 & 4. Glob search inside globalPlansDir
  let entries: string[];
  try {
    entries = await fs.readdir(globalPlansDir);
  } catch {
    // Directory doesn't exist or is unreadable — no global plans
    return null;
  }

  // Only consider .md files
  const mdFiles = entries.filter((e) => e.endsWith(".md"));

  const firstWord = featureName.split("-")[0] ?? featureName;

  // Pattern 3: filename contains featureName (suffix-named: "feature-name-majestic-toast.md")
  const suffixMatches = mdFiles.filter((e) => e.includes(featureName));

  // Pattern 4 (loose): filename contains first word of featureName
  const looseMatches = mdFiles.filter((e) => e.includes(firstWord) && !suffixMatches.includes(e));

  const candidates = [...suffixMatches, ...looseMatches];
  if (candidates.length === 0) return null;

  // Resolve, safety-check, then pick most recent by mtime
  type Candidate = { resolvedPath: string; mtimeMs: number };
  const checked: Candidate[] = [];

  for (const entry of candidates) {
    const candidate = path.resolve(path.join(globalPlansDir, entry));
    assertAllowedRoot(candidate);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        checked.push({ resolvedPath: candidate, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // Skip unreadable entries
    }
  }

  if (checked.length === 0) return null;

  // Sort descending by mtime — most recent first
  checked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return checked[0]!.resolvedPath;
}

/** Returns true if the path exists and is a readable regular file. */
async function _isReadableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}
