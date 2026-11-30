/**
 * queries-calibrate.ts — server-side helpers for the Calibrate page.
 *
 * Reads .claude/project-profile.md and .claude/knowledge/shared/* from a project
 * directory with path-containment safety (mirrors plan-paths.ts approach).
 *
 * All reads are best-effort: missing files return undefined, never throw.
 */

import { promises as fs } from "node:fs";
import path from "node:path";

export interface ProjectCalibration {
  /** Raw markdown from .claude/project-profile.md */
  profile?: string;
  /** Raw markdown from .claude/knowledge/shared/conventions.md */
  conventions?: string;
  /** Raw markdown from .claude/knowledge/shared/patterns.md */
  patterns?: string;
  /** Raw markdown from .claude/knowledge/shared/domain.md */
  domain?: string;
  /** Raw markdown from .claude/knowledge/shared/vocabulary.md */
  vocabulary?: string;
}

// ─── Path safety ──────────────────────────────────────────────────────────────

/**
 * Resolve a relative sub-path inside projectPath, asserting containment.
 * Returns null if the resolved path would escape the project directory.
 */
function safeClaude(projectPath: string, relParts: string[]): string | null {
  const resolvedProject = path.resolve(projectPath);
  const target = path.resolve(path.join(projectPath, ...relParts));
  if (
    target !== resolvedProject &&
    !target.startsWith(resolvedProject + path.sep)
  ) {
    return null; // path traversal blocked
  }
  return target;
}

async function readIfExists(absPath: string | null): Promise<string | undefined> {
  if (!absPath) return undefined;
  try {
    return await fs.readFile(absPath, "utf8");
  } catch {
    return undefined;
  }
}

// ─── Main export ──────────────────────────────────────────────────────────────

/**
 * Read the calibration files from a project directory.
 * All fields are optional — missing files return undefined.
 *
 * @param projectPath - Absolute path to the project root.
 */
export async function getProjectCalibration(
  projectPath: string | null | undefined,
): Promise<ProjectCalibration> {
  if (!projectPath) return {};

  const [profile, conventions, patterns, domain, vocabulary] =
    await Promise.all([
      readIfExists(safeClaude(projectPath, [".claude", "project-profile.md"])),
      readIfExists(
        safeClaude(projectPath, [".claude", "knowledge", "shared", "conventions.md"]),
      ),
      readIfExists(
        safeClaude(projectPath, [".claude", "knowledge", "shared", "patterns.md"]),
      ),
      readIfExists(
        safeClaude(projectPath, [".claude", "knowledge", "shared", "domain.md"]),
      ),
      readIfExists(
        safeClaude(projectPath, [".claude", "knowledge", "shared", "vocabulary.md"]),
      ),
    ]);

  return { profile, conventions, patterns, domain, vocabulary };
}
