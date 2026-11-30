import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  isToolkitInstalled,
  wikiIndexExists,
  listProjectArtifacts,
} from "../project-wiki";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "arth-wiki-test-"));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("isToolkitInstalled", () => {
  it("returns false when projectPath is null/undefined/empty", async () => {
    expect(await isToolkitInstalled(null)).toBe(false);
    expect(await isToolkitInstalled(undefined)).toBe(false);
    expect(await isToolkitInstalled("")).toBe(false);
  });

  it("returns false when .claude/.toolkit-setup-done is missing", async () => {
    expect(await isToolkitInstalled(tmpDir)).toBe(false);
  });

  it("returns true when .claude/.toolkit-setup-done exists", async () => {
    await fs.mkdir(path.join(tmpDir, ".claude"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, ".claude", ".toolkit-setup-done"), "1");
    expect(await isToolkitInstalled(tmpDir)).toBe(true);
  });

  it("returns false when the marker is a directory, not a file", async () => {
    await fs.mkdir(path.join(tmpDir, ".claude", ".toolkit-setup-done"), { recursive: true });
    expect(await isToolkitInstalled(tmpDir)).toBe(false);
  });
});

describe("listProjectArtifacts", () => {
  it("returns an empty array when projectPath is missing", async () => {
    expect(await listProjectArtifacts(null)).toEqual([]);
    expect(await listProjectArtifacts(undefined)).toEqual([]);
  });

  it("returns all expected groups even when none have files", async () => {
    const groups = await listProjectArtifacts(tmpDir);
    expect(groups.map((g) => g.key)).toEqual([
      "plans",
      "specs",
      "knowledge",
      "wikis",
      "analysis",
    ]);
    expect(groups.every((g) => g.artifacts.length === 0)).toBe(true);
  });

  it("collects markdown files from each group's directory", async () => {
    await fs.mkdir(path.join(tmpDir, ".claude", "plans"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, ".claude", "plans", "alpha.md"), "# alpha");
    await fs.writeFile(path.join(tmpDir, ".claude", "plans", "beta.md"), "# beta");
    await fs.writeFile(path.join(tmpDir, ".claude", "plans", "ignore.txt"), "skip");

    const groups = await listProjectArtifacts(tmpDir);
    const plans = groups.find((g) => g.key === "plans")!;
    const names = plans.artifacts.map((a) => a.name).sort();
    expect(names).toEqual(["alpha.md", "beta.md"]);
    expect(plans.artifacts[0].relPath.startsWith(".claude/plans/")).toBe(true);
  });

  it("recurses into knowledge/ but not plans/", async () => {
    await fs.mkdir(path.join(tmpDir, ".claude", "knowledge", "shared"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, ".claude", "knowledge", "shared", "conventions.md"),
      "# conventions",
    );
    await fs.mkdir(path.join(tmpDir, ".claude", "plans", "nested"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, ".claude", "plans", "nested", "deep.md"), "# deep");

    const groups = await listProjectArtifacts(tmpDir);
    const knowledge = groups.find((g) => g.key === "knowledge")!;
    const plans = groups.find((g) => g.key === "plans")!;

    expect(knowledge.artifacts.map((a) => a.name)).toContain("conventions.md");
    // plans is non-recursive — the nested file should not be picked up
    expect(plans.artifacts.find((a) => a.name === "deep.md")).toBeUndefined();
  });

  it("sorts artifacts most-recently-modified first", async () => {
    await fs.mkdir(path.join(tmpDir, ".claude", "specs"), { recursive: true });
    const olderPath = path.join(tmpDir, ".claude", "specs", "older.md");
    const newerPath = path.join(tmpDir, ".claude", "specs", "newer.md");
    await fs.writeFile(olderPath, "old");
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(olderPath, past, past);
    await fs.writeFile(newerPath, "new");

    const groups = await listProjectArtifacts(tmpDir);
    const specs = groups.find((g) => g.key === "specs")!;
    expect(specs.artifacts[0].name).toBe("newer.md");
    expect(specs.artifacts[1].name).toBe("older.md");
  });
});

describe("wikiIndexExists", () => {
  it("returns false when projectPath is missing", async () => {
    expect(await wikiIndexExists(null)).toBe(false);
    expect(await wikiIndexExists(undefined)).toBe(false);
  });

  it("returns false when the index file is absent", async () => {
    expect(await wikiIndexExists(tmpDir)).toBe(false);
  });

  it("returns true when .claude/html-wiki/index.html exists", async () => {
    await fs.mkdir(path.join(tmpDir, ".claude", "html-wiki"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, ".claude", "html-wiki", "index.html"), "<html></html>");
    expect(await wikiIndexExists(tmpDir)).toBe(true);
  });
});
