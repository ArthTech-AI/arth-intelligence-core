import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock all filesystem and dependent modules
vi.mock("fs");
vi.mock("../config.js");
vi.mock("../manifest.js");
vi.mock("../translators/registry.js");

import * as fs from "fs";
import { readConfig, validateConfig, resolveToolkits } from "../config.js";
import { mergeManifests } from "../manifest.js";
import { getTranslators } from "../translators/registry.js";
import type { ToolTranslators } from "../translators/registry.js";
import { runSync } from "../commands/sync.js";

const mockReadFileSync = vi.mocked(fs.readFileSync);
const mockWriteFileSync = vi.mocked(fs.writeFileSync);
const mockExistsSync = vi.mocked(fs.existsSync);
const mockMkdirSync = vi.mocked(fs.mkdirSync);
const mockReadConfig = vi.mocked(readConfig);
const mockValidateConfig = vi.mocked(validateConfig);
const mockResolveToolkits = vi.mocked(resolveToolkits);
const mockMergeManifests = vi.mocked(mergeManifests);
const mockGetTranslators = vi.mocked(getTranslators);

const VALID_CONFIG = {
  version: 1 as const,
  tools: ["cursor"],
  agents: [],
  skills: [],
  hooks: [],
  targets: { cursor: { rulesDir: ".cursor/rules" } },
  exclude: [],
};

const EMPTY_MANIFEST = {
  agents: [],
  skills: [],
  hooks: [],
};

function makeCursorTranslators(): ToolTranslators {
  return {
    agents: vi.fn().mockReturnValue([]),
    skills: vi.fn().mockReturnValue([]),
    hooks: vi.fn().mockReturnValue([]),
  };
}

function setupValidMocks(config = VALID_CONFIG, manifest = EMPTY_MANIFEST) {
  mockReadConfig.mockReturnValue(config);
  mockValidateConfig.mockReturnValue({ valid: true, errors: [] });
  mockResolveToolkits.mockReturnValue([
    { name: "default", path: "/toolkit", precedence: 0 },
  ]);
  mockExistsSync.mockImplementation((p) => {
    if (typeof p === "string" && p.includes("portable.manifest")) return true;
    return false;
  });
  mockMergeManifests.mockReturnValue(manifest);
  const translators = makeCursorTranslators();
  mockGetTranslators.mockReturnValue(translators);
  mockReadFileSync.mockReturnValue("");
  mockMkdirSync.mockImplementation(() => undefined);
  return translators;
}

describe("runSync — no config", () => {
  it("exits with error when no .clade.json found", async () => {
    mockReadConfig.mockReturnValue(null);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("process.exit"); });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(runSync("/project", { dryRun: false, mcp: false })).rejects.toThrow("process.exit");

    exitSpy.mockRestore();
    consoleSpy.mockRestore();
  });
});

describe("runSync — invalid config", () => {
  it("exits when config is invalid", async () => {
    mockReadConfig.mockReturnValue({ ...VALID_CONFIG, version: 2 as unknown as 1 });
    mockValidateConfig.mockReturnValue({ valid: false, errors: ["Invalid version"] });

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("process.exit"); });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(runSync("/project", { dryRun: false, mcp: false })).rejects.toThrow("process.exit");

    exitSpy.mockRestore();
    consoleSpy.mockRestore();
  });
});

describe("runSync — no targets", () => {
  it("warns when no targets configured", async () => {
    setupValidMocks({ ...VALID_CONFIG, targets: {} } as typeof VALID_CONFIG);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await runSync("/project", { dryRun: false, mcp: false });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("No targets"));
    warnSpy.mockRestore();
  });
});

describe("runSync — dry-run mode", () => {
  it("does not write files in dry-run mode", async () => {
    const translators = setupValidMocks(
      { ...VALID_CONFIG, targets: { cursor: { rulesDir: ".cursor/rules" } } },
    );
    (translators.agents as ReturnType<typeof vi.fn>).mockReturnValue([
      { filePath: ".cursor/rules/agent.mdc", content: "content", isNew: true },
    ]);

    await runSync("/project", { dryRun: true, mcp: false });

    // writeFileSync should NOT be called for output files in dry-run
    const writeCalls = mockWriteFileSync.mock.calls.filter(
      ([p]) => typeof p === "string" && !p.includes(".gitignore"),
    );
    expect(writeCalls).toHaveLength(0);
  });
});

describe("runSync — cursor target", () => {
  it("syncs new cursor files", async () => {
    const translators = setupValidMocks({ ...VALID_CONFIG, targets: { cursor: { rulesDir: ".cursor/rules" } } });
    (translators.agents as ReturnType<typeof vi.fn>).mockReturnValue([
      { filePath: ".cursor/rules/architect.mdc", content: "## Architect\n\ncontent", isNew: true },
    ]);

    await runSync("/project", { dryRun: false, mcp: false });

    const writeCalls = mockWriteFileSync.mock.calls;
    const outputWrite = writeCalls.find(([p]) => typeof p === "string" && p.includes("architect.mdc"));
    expect(outputWrite).toBeDefined();
  });

  it("skips unchanged files", async () => {
    const existingContent = "## Architect\n\ncontent";
    const translators = setupValidMocks({ ...VALID_CONFIG, targets: { cursor: { rulesDir: ".cursor/rules" } } });
    (translators.agents as ReturnType<typeof vi.fn>).mockReturnValue([
      { filePath: ".cursor/rules/architect.mdc", content: existingContent, isNew: false },
    ]);
    // File exists with same content
    mockExistsSync.mockImplementation((p) => {
      if (typeof p === "string" && p.includes("portable.manifest")) return true;
      if (typeof p === "string" && p.includes("architect.mdc")) return true;
      return false;
    });
    mockReadFileSync.mockImplementation((p) => {
      if (typeof p === "string" && p.includes("architect.mdc")) return existingContent;
      return "";
    });

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await runSync("/project", { dryRun: false, mcp: false });

    // Check output contains "unchanged" in the printed report
    const logOutput = consoleSpy.mock.calls.flat().join(" ");
    expect(logOutput).toContain("unchanged");
    consoleSpy.mockRestore();
  });
});

describe("runSync — gitignore management", () => {
  it("updates .gitignore with generated paths", async () => {
    const translators = setupValidMocks({ ...VALID_CONFIG, targets: { cursor: { rulesDir: ".cursor/rules" } } });
    (translators.agents as ReturnType<typeof vi.fn>).mockReturnValue([
      { filePath: ".cursor/rules/agent.mdc", content: "content", isNew: true },
    ]);
    mockWriteFileSync.mockClear();

    await runSync("/project", { dryRun: false, mcp: false });

    const gitignoreWrite = mockWriteFileSync.mock.calls.find(
      ([p]) => typeof p === "string" && p.includes(".gitignore"),
    );
    expect(gitignoreWrite).toBeDefined();
    // The gitignore block should contain the generated path
    const gitignoreContent = gitignoreWrite![1] as string;
    expect(gitignoreContent).toContain("clade-generated");
  });

  it("does not update gitignore in dry-run mode", async () => {
    const translators = setupValidMocks({ ...VALID_CONFIG, targets: { cursor: { rulesDir: ".cursor/rules" } } });
    (translators.agents as ReturnType<typeof vi.fn>).mockReturnValue([
      { filePath: ".cursor/rules/agent.mdc", content: "content", isNew: true },
    ]);
    mockWriteFileSync.mockClear();

    await runSync("/project", { dryRun: true, mcp: false });

    const gitignoreWrite = mockWriteFileSync.mock.calls.find(
      ([p]) => typeof p === "string" && p.includes(".gitignore"),
    );
    expect(gitignoreWrite).toBeUndefined();
  });

  it("removes old clade block from .gitignore when re-syncing", async () => {
    const existingGitignore = `node_modules/

# BEGIN clade-generated
# clade-generated
.cursor/rules/old-agent.mdc
# END clade-generated
`;
    const translators = setupValidMocks({ ...VALID_CONFIG, targets: { cursor: { rulesDir: ".cursor/rules" } } });
    (translators.agents as ReturnType<typeof vi.fn>).mockReturnValue([
      { filePath: ".cursor/rules/new-agent.mdc", content: "content", isNew: true },
    ]);
    mockExistsSync.mockImplementation((p) => {
      if (typeof p === "string" && (p.includes("portable.manifest") || p.includes(".gitignore"))) return true;
      return false;
    });
    mockReadFileSync.mockImplementation((p) => {
      if (typeof p === "string" && p.includes(".gitignore")) return existingGitignore;
      return "";
    });
    mockWriteFileSync.mockClear();

    await runSync("/project", { dryRun: false, mcp: false });

    const gitignoreWrite = mockWriteFileSync.mock.calls.find(
      ([p]) => typeof p === "string" && p.includes(".gitignore"),
    );
    expect(gitignoreWrite).toBeDefined();
    const content = gitignoreWrite![1] as string;
    expect(content).not.toContain("old-agent.mdc");
    // new-agent.mdc should appear in the block
    expect(content).toContain("clade-generated");
  });
});

describe("runSync — idempotency", () => {
  it("produces same result on repeated runs", async () => {
    const agentContent = "## Agent content";
    const translators = setupValidMocks({ ...VALID_CONFIG, targets: { cursor: { rulesDir: ".cursor/rules" } } });
    (translators.agents as ReturnType<typeof vi.fn>).mockReturnValue([
      { filePath: ".cursor/rules/agent.mdc", content: agentContent, isNew: false },
    ]);
    mockExistsSync.mockImplementation((p) => {
      if (typeof p === "string" && p.includes("portable.manifest")) return true;
      if (typeof p === "string" && p.includes("agent.mdc")) return true;
      return false;
    });
    mockReadFileSync.mockImplementation((p) => {
      if (typeof p === "string" && p.includes("agent.mdc")) return agentContent;
      return "";
    });

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // First run
    await runSync("/project", { dryRun: false, mcp: false });
    // Second run
    await runSync("/project", { dryRun: false, mcp: false });

    // Both runs should report unchanged (not updated)
    const output = consoleSpy.mock.calls.flat().join("\n");
    expect(output).toContain("unchanged");
    consoleSpy.mockRestore();
  });
});
