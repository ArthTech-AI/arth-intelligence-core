/**
 * plan-paths.test.ts — tests for assertSafePlanPath and findPlanPath (#82).
 *
 * Covers:
 * - assertSafePlanPath: validation + containment
 * - findPlanPath: project-local hit, global exact, glob suffix, loose glob,
 *   mtime-based selection, path-traversal rejection, not-found → null
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { assertSafePlanPath, findPlanPath } from "../plan-paths";

// ── Helpers ──────────────────────────────────────────────────────────────────

let tmpDir: string;
let projectDir: string;
let globalPlansDir: string;

// Override os.homedir() for tests — we patch it via the module system.
// Simpler approach: create a tmp dir and pass fake projectPath / redefine HOME.
// We use a real tmp dir + stub the HOME via env for the duration of each test.
const origHome = os.homedir();

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-paths-test-"));
  projectDir = path.join(tmpDir, "my-project");
  globalPlansDir = path.join(tmpDir, "fake-home", ".claude", "plans");
  await fs.mkdir(path.join(projectDir, ".claude", "plans"), { recursive: true });
  await fs.mkdir(globalPlansDir, { recursive: true });

  // Patch HOME so os.homedir() returns our fake home
  process.env["HOME"] = path.join(tmpDir, "fake-home");
});

afterEach(async () => {
  process.env["HOME"] = origHome;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// ── assertSafePlanPath ────────────────────────────────────────────────────────

describe("assertSafePlanPath", () => {
  it("returns project-local path for valid feature name", () => {
    const result = assertSafePlanPath(projectDir, "my-feature");
    expect(result).toBe(path.resolve(path.join(projectDir, ".claude", "plans", "my-feature.md")));
  });

  it("throws invalid_feature_name for names with path separators", () => {
    expect(() => assertSafePlanPath(projectDir, "../../../etc/passwd")).toThrow("invalid_feature_name");
  });

  it("throws invalid_feature_name for empty string", () => {
    expect(() => assertSafePlanPath(projectDir, "")).toThrow("invalid_feature_name");
  });

  it("throws invalid_feature_name for names with uppercase", () => {
    expect(() => assertSafePlanPath(projectDir, "MyFeature")).toThrow("invalid_feature_name");
  });

  it("throws invalid_feature_name for names with spaces", () => {
    expect(() => assertSafePlanPath(projectDir, "my feature")).toThrow("invalid_feature_name");
  });

  it("throws invalid_feature_name for name longer than 60 chars", () => {
    const long = "a".repeat(61);
    expect(() => assertSafePlanPath(projectDir, long)).toThrow("invalid_feature_name");
  });

  it("allows 60-char name", () => {
    const maxLen = "a" + "b".repeat(59); // 60 chars
    const result = assertSafePlanPath(projectDir, maxLen);
    expect(result).toContain(maxLen + ".md");
  });
});

// ── findPlanPath ──────────────────────────────────────────────────────────────

describe("findPlanPath — project-local exact hit", () => {
  it("returns project-local path when the file exists there", async () => {
    const planFile = path.join(projectDir, ".claude", "plans", "my-feature.md");
    await fs.writeFile(planFile, "# My feature plan");

    const result = await findPlanPath(projectDir, "my-feature");
    expect(result).toBe(path.resolve(planFile));
  });
});

describe("findPlanPath — global exact hit (project-local missing)", () => {
  it("falls back to ~/.claude/plans/{featureName}.md", async () => {
    const globalFile = path.join(globalPlansDir, "my-feature.md");
    await fs.writeFile(globalFile, "# Global plan");

    const result = await findPlanPath(projectDir, "my-feature");
    expect(result).toBe(path.resolve(globalFile));
  });
});

describe("findPlanPath — glob suffix match", () => {
  it("finds toolkit-style suffixed plan via *featureName* glob", async () => {
    const suffixed = path.join(globalPlansDir, "my-feature-majestic-toast.md");
    await fs.writeFile(suffixed, "# Plan with suffix");

    const result = await findPlanPath(projectDir, "my-feature");
    expect(result).toBe(path.resolve(suffixed));
  });
});

describe("findPlanPath — mtime-based selection", () => {
  it("returns the most recently modified file when multiple suffix matches exist", async () => {
    const older = path.join(globalPlansDir, "my-feature-alpha.md");
    const newer = path.join(globalPlansDir, "my-feature-beta.md");

    await fs.writeFile(older, "older plan");
    // Small delay to ensure different mtime
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(newer, "newer plan");

    const result = await findPlanPath(projectDir, "my-feature");
    expect(result).toBe(path.resolve(newer));
  });
});

describe("findPlanPath — path traversal rejection", () => {
  it("throws path_traversal_blocked for featureName containing path separators", async () => {
    await expect(findPlanPath(projectDir, "../../../etc/passwd")).rejects.toThrow("invalid_feature_name");
  });
});

describe("findPlanPath — not found returns null", () => {
  it("returns null when no plan file exists in project-local or global", async () => {
    const result = await findPlanPath(projectDir, "nonexistent-feature");
    expect(result).toBeNull();
  });
});

describe("findPlanPath — project-local takes precedence over global", () => {
  it("prefers project-local over global when both exist", async () => {
    const localFile = path.join(projectDir, ".claude", "plans", "my-feature.md");
    const globalFile = path.join(globalPlansDir, "my-feature.md");

    await fs.writeFile(localFile, "# Local plan");
    await fs.writeFile(globalFile, "# Global plan");

    const result = await findPlanPath(projectDir, "my-feature");
    expect(result).toBe(path.resolve(localFile));
  });
});

describe("findPlanPath — loose first-word glob", () => {
  it("matches via first word when no exact or suffix match exists", async () => {
    // featureName = "last-seen-timestamp", first word = "last"
    const looseMatch = path.join(globalPlansDir, "last-seen-timestamp-epic-moon.md");
    await fs.writeFile(looseMatch, "# Loose match plan");

    const result = await findPlanPath(projectDir, "last-seen-timestamp");
    expect(result).toBe(path.resolve(looseMatch));
  });
});
