import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "path";
import { homedir } from "os";

// We use vi.mock for fs so we don't need real files
vi.mock("fs");
vi.mock("gray-matter", () => ({
  default: vi.fn(),
}));

import * as fs from "fs";
import matter from "gray-matter";

import {
  resolveToolkitPath,
  parseAgentFile,
  parseSkillFile,
  parseHookFile,
  parseManifest,
} from "../manifest.js";

const mockReadFileSync = vi.mocked(fs.readFileSync);
const mockExistsSync = vi.mocked(fs.existsSync);
const mockMatter = vi.mocked(matter);

describe("resolveToolkitPath", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env["CLAUDE_AGENTS_PATH"];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("uses CLAUDE_AGENTS_PATH env var when set", () => {
    process.env["CLAUDE_AGENTS_PATH"] = "/custom/path";
    expect(resolveToolkitPath()).toBe("/custom/path");
  });

  it("env var takes priority over config toolkitPath", () => {
    process.env["CLAUDE_AGENTS_PATH"] = "/env/path";
    expect(resolveToolkitPath("/config/path")).toBe("/env/path");
  });

  it("uses configToolkitPath when env var not set", () => {
    expect(resolveToolkitPath("/config/path")).toBe("/config/path");
  });

  it("falls back to ~/.claude-agents when nothing provided", () => {
    expect(resolveToolkitPath()).toBe(join(homedir(), ".claude-agents"));
  });
});

describe("parseAgentFile", () => {
  it("parses agent file with all frontmatter fields", () => {
    mockReadFileSync.mockReturnValue(
      "---\nname: my-agent\ndescription: A test agent\nmodel: sonnet\ntools: bash, read\n---\nAgent body here.",
    );
    mockMatter.mockReturnValue({
      data: { name: "my-agent", description: "A test agent", model: "sonnet", tools: "bash, read" },
      content: "\nAgent body here.",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseAgentFile("/path/to/agent.md");

    expect(result.name).toBe("my-agent");
    expect(result.description).toBe("A test agent");
    expect(result.model).toBe("sonnet");
    expect(result.tools).toEqual(["bash", "read"]);
    expect(result.body).toBe("Agent body here.");
    expect(result.sourcePath).toBe("/path/to/agent.md");
  });

  it("uses array tools when provided as array", () => {
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: { name: "agent", tools: ["bash", "read", "write"] },
      content: "\nbody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseAgentFile("/path/to/agent.md");
    expect(result.tools).toEqual(["bash", "read", "write"]);
  });

  it("falls back to filename as name when not in frontmatter", () => {
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: {},
      content: "\nbody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseAgentFile("/path/to/my-agent.md");
    expect(result.name).toBe("my-agent");
  });

  it("defaults model to sonnet when not in frontmatter", () => {
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: { name: "agent" },
      content: "\nbody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseAgentFile("/path/to/agent.md");
    expect(result.model).toBe("sonnet");
  });

  it("defaults empty tools array when not in frontmatter", () => {
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: { name: "agent" },
      content: "\nbody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseAgentFile("/path/to/agent.md");
    expect(result.tools).toEqual([]);
  });

  it("trims leading/trailing whitespace from body", () => {
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: { name: "agent" },
      content: "\n\n  body content  \n\n",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseAgentFile("/path/to/agent.md");
    expect(result.body).toBe("body content");
  });
});

describe("parseSkillFile", () => {
  it("parses a .md skill file directly", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: { name: "my-skill", description: "My skill desc" },
      content: "\nSkill body.",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseSkillFile("/path/skills/my-skill.md");

    expect(result.name).toBe("my-skill");
    expect(result.description).toBe("My skill desc");
    expect(result.body).toBe("Skill body.");
    expect(result.isDir).toBe(false);
    expect(result.sourcePath).toBe("/path/skills/my-skill.md");
  });

  it("detects directory-based skill and reads SKILL.md inside", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: { name: "dir-skill", description: "Dir skill desc" },
      content: "\nDir skill body.",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseSkillFile("/path/skills/dir-skill");

    expect(result.isDir).toBe(true);
    expect(result.name).toBe("dir-skill");
  });

  it("returns empty body with warning when SKILL.md missing in dir", () => {
    const consoleSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockExistsSync.mockReturnValue(false);

    const result = parseSkillFile("/path/skills/missing-skill");

    expect(result.body).toBe("");
    expect(result.name).toBe("missing-skill");
    expect(result.isDir).toBe(true);
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("SKILL.md not found"),
    );

    consoleSpy.mockRestore();
  });

  it("falls back to basename as name when not in frontmatter", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("content");
    mockMatter.mockReturnValue({
      data: {},
      content: "\nbody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseSkillFile("/path/skills/fallback-skill.md");
    expect(result.name).toBe("fallback-skill");
  });
});

describe("parseHookFile", () => {
  it("parses a hook file and infers hookType from filename", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("#!/bin/bash\n# Hook content");

    const result = parseHookFile("/hooks/pre-bash-guard.sh");

    expect(result.name).toBe("pre-bash-guard");
    expect(result.filename).toBe("pre-bash-guard.sh");
    expect(result.hookType).toBe("PreToolUse");
    expect(result.sourcePath).toBe("/hooks/pre-bash-guard.sh");
  });

  it("infers PostToolUse for post- prefix hooks", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("content");

    const result = parseHookFile("/hooks/post-test-summary.sh");
    expect(result.hookType).toBe("PostToolUse");
  });

  it("infers UserPromptSubmit for triage-router", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("content");

    const result = parseHookFile("/hooks/triage-router.sh");
    expect(result.hookType).toBe("UserPromptSubmit");
  });

  it("infers UserPromptSubmit for session-bootstrap", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("content");

    const result = parseHookFile("/hooks/session-bootstrap.sh");
    expect(result.hookType).toBe("UserPromptSubmit");
  });

  it("infers UserPromptSubmit for sync- prefixed hooks", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("content");

    const result = parseHookFile("/hooks/sync-agents.sh");
    expect(result.hookType).toBe("UserPromptSubmit");
  });

  it("returns empty content when file does not exist", () => {
    mockExistsSync.mockReturnValue(false);

    const result = parseHookFile("/hooks/missing.sh");
    expect(result.content).toBe("");
    expect(result.name).toBe("missing");
  });
});

describe("parseManifest", () => {
  it("parses agents, skills, and hooks from manifest file", () => {
    const toolkitPath = "/toolkit";
    const manifestContent = `
# comment
agent agents/architect.md
skill skills/planning.md
hook hooks/pre-bash-guard.sh
`.trim();

    mockReadFileSync.mockImplementation((p: unknown) => {
      if (typeof p === "string" && p.includes("portable.manifest")) {
        return manifestContent;
      }
      return "file content";
    });

    mockExistsSync.mockReturnValue(true);

    mockMatter.mockReturnValue({
      data: { name: "test", description: "Test agent", model: "sonnet" },
      content: "\nBody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseManifest("/toolkit/portable.manifest", toolkitPath);

    expect(result.agents).toHaveLength(1);
    expect(result.skills).toHaveLength(1);
    expect(result.hooks).toHaveLength(1);
  });

  it("skips comments and blank lines", () => {
    const manifestContent = `
# This is a comment

# Another comment
agent agents/test.md
`.trim();

    mockReadFileSync.mockImplementation((p: unknown) => {
      if (typeof p === "string" && p.includes("portable.manifest")) {
        return manifestContent;
      }
      return "content";
    });
    mockExistsSync.mockReturnValue(true);
    mockMatter.mockReturnValue({
      data: { name: "test", description: "", model: "sonnet" },
      content: "\nbody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    const result = parseManifest("/toolkit/portable.manifest", "/toolkit");

    expect(result.agents).toHaveLength(1);
    expect(result.skills).toHaveLength(0);
    expect(result.hooks).toHaveLength(0);
  });

  it("skips non-existent files", () => {
    const manifestContent = "agent agents/missing.md";

    mockReadFileSync.mockImplementation((p: unknown) => {
      if (typeof p === "string" && p.includes("portable.manifest")) {
        return manifestContent;
      }
      return "content";
    });
    mockExistsSync.mockReturnValue(false);

    const result = parseManifest("/toolkit/portable.manifest", "/toolkit");

    expect(result.agents).toHaveLength(0);
  });

  it("ignores railway-skill-dir entries", () => {
    const manifestContent = "railway-skill-dir skills/railway";

    mockReadFileSync.mockReturnValue(manifestContent);
    mockExistsSync.mockReturnValue(true);

    const result = parseManifest("/toolkit/portable.manifest", "/toolkit");

    expect(result.skills).toHaveLength(0);
  });

  it("ignores unknown type entries", () => {
    const manifestContent = "unknown-type some/path";

    mockReadFileSync.mockReturnValue(manifestContent);
    mockExistsSync.mockReturnValue(true);

    const result = parseManifest("/toolkit/portable.manifest", "/toolkit");

    expect(result.agents).toHaveLength(0);
    expect(result.skills).toHaveLength(0);
    expect(result.hooks).toHaveLength(0);
  });

  it("uses dirname of manifest as default toolkit path", () => {
    const manifestContent = "agent agents/test.md";

    mockReadFileSync.mockImplementation((p: unknown) => {
      if (typeof p === "string" && p.endsWith(".manifest")) {
        return manifestContent;
      }
      return "content";
    });
    mockExistsSync.mockReturnValue(true);
    mockMatter.mockReturnValue({
      data: { name: "test", description: "", model: "sonnet" },
      content: "\nbody",
      orig: "",
      language: "yaml",
      matter: "",
      stringify: () => "",
    });

    // No toolkitPath provided — should use dirname of manifest
    const result = parseManifest("/my/toolkit/portable.manifest");

    expect(result.agents).toHaveLength(1);
  });
});
