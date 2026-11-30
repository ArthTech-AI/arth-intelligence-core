/**
 * setup.test.ts — unit tests for CLI setup command pure logic.
 *
 * Tests the exported pure helpers from setup.ts that do not require
 * a live database, filesystem I/O, or subprocess execution:
 *   - canonicalToolName: user-facing → DB canonical name mapping
 *   - parseInstallOutput: JSON extraction from install.sh stdout
 *   - discoverToolkitPath: config vs env vs default fallback chain
 *
 * No database, network, or process.env side effects required
 * (env overrides are reset after each test that sets them).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import {
  canonicalToolName,
  parseInstallOutput,
  discoverToolkitPath,
  type InstallJsonSummary,
} from "../commands/setup.js";
import type { ArthGlobalConfig } from "@arth/shared";

// ─── canonicalToolName ────────────────────────────────────────────────────────

describe("canonicalToolName", () => {
  it("maps codex → codex-cli", () => {
    expect(canonicalToolName("codex")).toBe("codex-cli");
  });

  it("maps gemini → gemini-cli", () => {
    expect(canonicalToolName("gemini")).toBe("gemini-cli");
  });

  it("passes through cursor unchanged", () => {
    expect(canonicalToolName("cursor")).toBe("cursor");
  });

  it("passes through kiro unchanged", () => {
    expect(canonicalToolName("kiro")).toBe("kiro");
  });

  it("passes through unknown names unchanged (identity fallback)", () => {
    expect(canonicalToolName("my-custom-tool")).toBe("my-custom-tool");
    expect(canonicalToolName("")).toBe("");
  });

  it("does not map claude-code (not in the alias table)", () => {
    expect(canonicalToolName("claude-code")).toBe("claude-code");
  });
});

// ─── parseInstallOutput ───────────────────────────────────────────────────────

const SAMPLE_SUMMARY: InstallJsonSummary = {
  status: "success",
  mode: "install",
  target: "/home/test/project",
  stats: { created: 12, updated: 3, skipped: 1, errors: 0 },
  categories: "core,strategy,development",
  configPath: "/home/test/project/.claude/settings.json",
};

describe("parseInstallOutput", () => {
  it("parses valid JSON on the last line", () => {
    const output = `Installing...\nDone.\n${JSON.stringify(SAMPLE_SUMMARY)}\n`;
    const result = parseInstallOutput(output);
    expect(result).toEqual(SAMPLE_SUMMARY);
  });

  it("finds JSON when it is not on the last line (searches backwards)", () => {
    const output = `${JSON.stringify(SAMPLE_SUMMARY)}\nSome trailing log line\n`;
    const result = parseInstallOutput(output);
    expect(result).toEqual(SAMPLE_SUMMARY);
  });

  it("parses JSON embedded among non-JSON log lines", () => {
    const output = [
      "Step 1: resolving categories",
      "Step 2: linking files",
      JSON.stringify(SAMPLE_SUMMARY),
      "Installation complete",
    ].join("\n");
    const result = parseInstallOutput(output);
    expect(result).toEqual(SAMPLE_SUMMARY);
  });

  it("returns null when output has no JSON", () => {
    const result = parseInstallOutput("No JSON here\nJust plain text\n");
    expect(result).toBeNull();
  });

  it("returns null for empty output", () => {
    expect(parseInstallOutput("")).toBeNull();
    expect(parseInstallOutput("\n\n")).toBeNull();
  });

  it("returns null when only invalid JSON is present", () => {
    const result = parseInstallOutput("{invalid json here}\nMore text\n");
    expect(result).toBeNull();
  });

  it("picks the last valid JSON when multiple JSON objects appear", () => {
    const first = JSON.stringify({ status: "partial", stats: { created: 0, updated: 0, skipped: 0, errors: 0 }, mode: "check", target: "/a", categories: "", configPath: "" });
    const last = JSON.stringify(SAMPLE_SUMMARY);
    const output = `${first}\nMore logs\n${last}\n`;
    // searches from the bottom, so it should return SAMPLE_SUMMARY (the last one)
    const result = parseInstallOutput(output);
    expect(result).toEqual(SAMPLE_SUMMARY);
  });

  it("handles JSON with whitespace around it", () => {
    const output = `   ${JSON.stringify(SAMPLE_SUMMARY)}   `;
    const result = parseInstallOutput(output);
    expect(result).toEqual(SAMPLE_SUMMARY);
  });

  it("correctly extracts stats fields", () => {
    const summary: InstallJsonSummary = {
      ...SAMPLE_SUMMARY,
      stats: { created: 42, updated: 7, skipped: 0, errors: 2 },
    };
    const result = parseInstallOutput(JSON.stringify(summary));
    expect(result?.stats.created).toBe(42);
    expect(result?.stats.updated).toBe(7);
    expect(result?.stats.errors).toBe(2);
  });
});

// ─── discoverToolkitPath ──────────────────────────────────────────────────────

describe("discoverToolkitPath", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Isolate env between tests
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns globalConfig.toolkitPath when set", () => {
    const config = { toolkitPath: "/custom/toolkit" } as ArthGlobalConfig;
    expect(discoverToolkitPath(config)).toBe("/custom/toolkit");
  });

  it("config toolkitPath takes priority over env CLAUDE_AGENTS_PATH", () => {
    process.env["CLAUDE_AGENTS_PATH"] = "/env/toolkit";
    const config = { toolkitPath: "/config/toolkit" } as ArthGlobalConfig;
    expect(discoverToolkitPath(config)).toBe("/config/toolkit");
  });

  it("falls back to CLAUDE_AGENTS_PATH when config has no toolkitPath", () => {
    process.env["CLAUDE_AGENTS_PATH"] = "/env/claude-agents";
    const config = {} as ArthGlobalConfig;
    expect(discoverToolkitPath(config)).toBe("/env/claude-agents");
  });

  it("falls back to ~/.claude-agents when neither config nor env is set", () => {
    delete process.env["CLAUDE_AGENTS_PATH"];
    const config = {} as ArthGlobalConfig;
    const result = discoverToolkitPath(config);
    expect(result).toBe(path.join(os.homedir(), ".claude-agents"));
  });

  it("returns null when config explicitly has no toolkitPath and env is empty string", () => {
    // Empty string is falsy — should fall through to default
    process.env["CLAUDE_AGENTS_PATH"] = "";
    const config = {} as ArthGlobalConfig;
    const result = discoverToolkitPath(config);
    // empty string is falsy, so falls through to default
    expect(result).toBe(path.join(os.homedir(), ".claude-agents"));
  });
});
