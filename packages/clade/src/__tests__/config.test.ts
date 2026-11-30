import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("fs");
vi.mock("child_process");

import * as fs from "fs";
import * as childProcess from "child_process";

const mockReadFileSync = vi.mocked(fs.readFileSync);
const mockWriteFileSync = vi.mocked(fs.writeFileSync);
const mockExistsSync = vi.mocked(fs.existsSync);
const mockExecSync = vi.mocked(childProcess.execSync);

import {
  readConfig,
  writeConfig,
  validateConfig,
  detectInstalledTools,
  defaultConfig,
  getTargetDefaults,
  CONFIG_FILENAME,
} from "../config.js";
import type { CladeConfig } from "../config.js";

const VALID_CONFIG: CladeConfig = {
  version: 1,
  tools: ["cursor"],
  agents: ["architect", "frontend"],
  skills: ["planning"],
  hooks: ["pre-bash-guard.sh"],
  targets: {
    cursor: { rulesDir: ".cursor/rules" },
  },
  exclude: [],
};

describe("readConfig", () => {
  it("returns null when .clade.json does not exist", () => {
    mockExistsSync.mockReturnValue(false);
    const result = readConfig("/some/dir");
    expect(result).toBeNull();
  });

  it("parses and returns config when file exists", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify(VALID_CONFIG));

    const result = readConfig("/some/dir");

    expect(result).toEqual(VALID_CONFIG);
    expect(result?.version).toBe(1);
    expect(result?.tools).toContain("cursor");
  });

  it("reads from correct path (.clade.json inside project dir)", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify(VALID_CONFIG));

    readConfig("/my/project");

    expect(mockReadFileSync).toHaveBeenCalledWith(
      expect.stringContaining(CONFIG_FILENAME),
      "utf-8",
    );
  });
});

describe("writeConfig", () => {
  it("writes config as formatted JSON with newline", () => {
    writeConfig("/my/project", VALID_CONFIG);

    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining(CONFIG_FILENAME),
      expect.stringMatching(/\n$/),
      "utf-8",
    );
  });

  it("writes valid JSON that can be round-tripped", () => {
    let writtenContent = "";
    mockWriteFileSync.mockImplementation((_p, content) => {
      writtenContent = content as string;
    });

    writeConfig("/project", VALID_CONFIG);
    const parsed = JSON.parse(writtenContent) as CladeConfig;

    expect(parsed.version).toBe(1);
    expect(parsed.tools).toEqual(["cursor"]);
    expect(parsed.agents).toEqual(["architect", "frontend"]);
  });
});

describe("readConfig/writeConfig round-trip", () => {
  it("reads back what was written", () => {
    let storedContent = "";
    mockWriteFileSync.mockImplementation((_p, content) => {
      storedContent = content as string;
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => storedContent);

    writeConfig("/project", VALID_CONFIG);
    const result = readConfig("/project");

    expect(result).toEqual(VALID_CONFIG);
  });
});

describe("validateConfig", () => {
  it("validates a correct config", () => {
    const result = validateConfig(VALID_CONFIG);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("rejects null config", () => {
    const result = validateConfig(null);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("JSON object"))).toBe(true);
  });

  it("rejects non-object config", () => {
    const result = validateConfig("not an object");
    expect(result.valid).toBe(false);
  });

  it("rejects wrong version number", () => {
    const result = validateConfig({ ...VALID_CONFIG, version: 2 });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("version"))).toBe(true);
  });

  it("rejects non-array tools", () => {
    const result = validateConfig({ ...VALID_CONFIG, tools: "cursor" });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("tools"))).toBe(true);
  });

  it("rejects non-array agents", () => {
    const result = validateConfig({ ...VALID_CONFIG, agents: "architect" });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("agents"))).toBe(true);
  });

  it("rejects non-array skills", () => {
    const result = validateConfig({ ...VALID_CONFIG, skills: "planning" });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("skills"))).toBe(true);
  });

  it("rejects non-array hooks", () => {
    const result = validateConfig({ ...VALID_CONFIG, hooks: "pre-bash-guard" });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("hooks"))).toBe(true);
  });

  it("rejects non-object targets", () => {
    const result = validateConfig({ ...VALID_CONFIG, targets: "cursor" });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("targets"))).toBe(true);
  });

  it("rejects null targets", () => {
    const result = validateConfig({ ...VALID_CONFIG, targets: null });
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes("targets"))).toBe(true);
  });

  it("collects multiple errors", () => {
    const result = validateConfig({ version: 2, tools: "x", agents: "y", skills: 1, hooks: null, targets: [] });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(1);
  });
});

describe("defaultConfig", () => {
  it("returns a valid default config", () => {
    const config = defaultConfig();
    const validation = validateConfig(config);

    expect(validation.valid).toBe(true);
    expect(config.version).toBe(1);
    expect(config.tools).toEqual([]);
    expect(config.agents).toEqual([]);
    expect(config.skills).toEqual([]);
    expect(config.hooks).toEqual([]);
    expect(config.targets).toEqual({});
  });
});

describe("detectInstalledTools", () => {
  beforeEach(() => {
    mockExecSync.mockReset();
  });

  it("returns array of tools with installed status", () => {
    mockExecSync.mockImplementation((cmd: string) => {
      if (typeof cmd === "string" && cmd.includes("cursor")) return "/usr/bin/cursor";
      throw new Error("not found");
    });

    const tools = detectInstalledTools();

    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      expect(tool).toHaveProperty("name");
      expect(tool).toHaveProperty("command");
      expect(tool).toHaveProperty("installed");
    }
  });

  it("marks tool as installed when which succeeds", () => {
    mockExecSync.mockReturnValue("/usr/bin/cursor");

    const tools = detectInstalledTools();
    const cursor = tools.find(t => t.name === "cursor");

    expect(cursor?.installed).toBe(true);
    expect(cursor?.path).toBe("/usr/bin/cursor");
  });

  it("marks tool as not installed when which throws", () => {
    mockExecSync.mockImplementation(() => { throw new Error("not found"); });

    const tools = detectInstalledTools();
    const cursor = tools.find(t => t.name === "cursor");

    expect(cursor?.installed).toBe(false);
    expect(cursor?.path).toBeUndefined();
  });

  it("detects all expected tools", () => {
    mockExecSync.mockImplementation(() => { throw new Error("not found"); });

    const tools = detectInstalledTools();
    const names = tools.map(t => t.name);

    expect(names).toContain("cursor");
    expect(names).toContain("codex");
    expect(names).toContain("kiro");
    expect(names).toContain("gemini");
    expect(names).toContain("claude");
  });
});

describe("getTargetDefaults", () => {
  it("returns cursor defaults", () => {
    const defaults = getTargetDefaults("cursor");
    expect(defaults).toEqual({ rulesDir: ".cursor/rules" });
  });

  it("returns codex defaults", () => {
    const defaults = getTargetDefaults("codex");
    expect(defaults).toEqual({ agentsFile: "AGENTS.md" });
  });

  it("returns kiro defaults", () => {
    const defaults = getTargetDefaults("kiro");
    expect(defaults).toEqual({ specsDir: ".kiro/specs", steeringDir: ".kiro/steering" });
  });

  it("returns gemini defaults", () => {
    const defaults = getTargetDefaults("gemini");
    expect(defaults).toEqual({ configFile: "GEMINI.md" });
  });

  it("returns empty object for unknown tool", () => {
    const defaults = getTargetDefaults("unknown-tool");
    expect(defaults).toEqual({});
  });
});
