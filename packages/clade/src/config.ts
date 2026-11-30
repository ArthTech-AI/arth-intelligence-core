import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { execSync } from "child_process";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ToolkitEntry {
  name: string;
  path: string;
  precedence?: number; // lower = higher priority
}

export interface CladeConfig {
  version: 1;
  toolkitPath?: string;
  toolkits?: ToolkitEntry[];
  tools: string[];
  agents: string[];
  skills: string[];
  hooks: string[];
  targets: {
    cursor?: { rulesDir?: string };
    codex?: { agentsFile?: string };
    kiro?: { specsDir?: string; steeringDir?: string };
    gemini?: { configFile?: string };
  };
  exclude?: string[];
}

// ─── Toolkit Resolution ──────────────────────────────────────────────────────

/**
 * Normalize config to always return a sorted toolkits array.
 * If `toolkits` is defined, returns it sorted by precedence (lower first).
 * If only `toolkitPath` is set, wraps it as a single-entry toolkits array.
 * Falls back to ~/.claude-agents if nothing is configured.
 */
export function resolveToolkits(config: CladeConfig): ToolkitEntry[] {
  if (config.toolkits && config.toolkits.length > 0) {
    return [...config.toolkits].sort(
      (a, b) => (a.precedence ?? 100) - (b.precedence ?? 100),
    );
  }

  if (config.toolkitPath) {
    return [{ name: "default", path: config.toolkitPath, precedence: 0 }];
  }

  // Check env var
  if (process.env.CLAUDE_AGENTS_PATH) {
    return [{ name: "default", path: process.env.CLAUDE_AGENTS_PATH, precedence: 0 }];
  }

  return [{ name: "default", path: join(homedir(), ".claude-agents"), precedence: 0 }];
}

export const CONFIG_FILENAME = ".clade.json";

// ─── Default Config ───────────────────────────────────────────────────────────

export function defaultConfig(): CladeConfig {
  return {
    version: 1,
    tools: [],
    agents: [],
    skills: [],
    hooks: [],
    targets: {},
    exclude: [],
  };
}

// ─── Read / Write ─────────────────────────────────────────────────────────────

/**
 * Read .claude-agents.conf (bash key=value format written by install.sh).
 * Returns a CladeConfig derived from the installed items, or null if not found.
 */
export function readConfFile(projectDir: string): CladeConfig | null {
  const confPath = join(projectDir, ".claude", ".claude-agents.conf");
  if (!existsSync(confPath)) return null;

  const content = readFileSync(confPath, "utf-8");
  const vars: Record<string, string> = {};

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Z_]+)="([^"]*)"$/);
    if (match) {
      vars[match[1]] = match[2];
    }
  }

  const agents = vars["INSTALLED_AGENTS"]?.split(/\s+/).filter(Boolean) ?? [];
  const skills = vars["INSTALLED_SKILLS"]?.split(/\s+/).filter(Boolean) ?? [];
  const hooks = vars["INSTALLED_HOOKS"]?.split(/\s+/).filter(Boolean) ?? [];

  return {
    version: 1,
    tools: [],
    agents,
    skills,
    hooks,
    targets: {},
  };
}

export function readConfig(projectDir: string): CladeConfig | null {
  // 1. Try .clade.json first (explicit config — backwards compat)
  const configPath = join(projectDir, CONFIG_FILENAME);
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf-8");
    return JSON.parse(raw) as CladeConfig;
  }

  // 2. Try .claude-agents.conf (derive from install.sh config)
  return readConfFile(projectDir);
}

export function writeConfig(projectDir: string, config: CladeConfig): void {
  const configPath = join(projectDir, CONFIG_FILENAME);
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

// ─── Validation ───────────────────────────────────────────────────────────────

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateConfig(config: unknown): ValidationResult {
  const errors: string[] = [];

  if (typeof config !== "object" || config === null) {
    return { valid: false, errors: ["Config must be a JSON object"] };
  }

  const cfg = config as Record<string, unknown>;

  if (cfg["version"] !== 1) {
    errors.push(`Invalid version: expected 1, got ${cfg["version"]}`);
  }

  if (!Array.isArray(cfg["tools"])) {
    errors.push("tools must be an array");
  }

  if (!Array.isArray(cfg["agents"])) {
    errors.push("agents must be an array");
  }

  if (!Array.isArray(cfg["skills"])) {
    errors.push("skills must be an array");
  }

  if (!Array.isArray(cfg["hooks"])) {
    errors.push("hooks must be an array");
  }

  if (typeof cfg["targets"] !== "object" || cfg["targets"] === null) {
    errors.push("targets must be an object");
  }

  // Validate toolkits array if present
  if (cfg["toolkits"] !== undefined) {
    if (!Array.isArray(cfg["toolkits"])) {
      errors.push("toolkits must be an array");
    } else {
      for (let i = 0; i < cfg["toolkits"].length; i++) {
        const tk = cfg["toolkits"][i] as Record<string, unknown>;
        if (typeof tk["name"] !== "string" || !tk["name"]) {
          errors.push(`toolkits[${i}].name must be a non-empty string`);
        }
        if (typeof tk["path"] !== "string" || !tk["path"]) {
          errors.push(`toolkits[${i}].path must be a non-empty string`);
        }
        if (tk["precedence"] !== undefined && typeof tk["precedence"] !== "number") {
          errors.push(`toolkits[${i}].precedence must be a number`);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

// ─── Tool Detection ───────────────────────────────────────────────────────────

export interface DetectedTool {
  name: string;
  command: string;
  installed: boolean;
  path?: string;
}

const TOOLS_TO_DETECT: { name: string; command: string }[] = [
  { name: "cursor", command: "cursor" },
  { name: "codex", command: "codex" },
  { name: "kiro", command: "kiro" },
  { name: "gemini", command: "gemini" },
  { name: "claude", command: "claude" },
];

function whichCommand(cmd: string): string | undefined {
  try {
    const result = execSync(`which ${cmd}`, {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 3000,
    })
      .toString()
      .trim();
    return result || undefined;
  } catch {
    return undefined;
  }
}

export function detectInstalledTools(): DetectedTool[] {
  return TOOLS_TO_DETECT.map(({ name, command }) => {
    const path = whichCommand(command);
    return {
      name,
      command,
      installed: Boolean(path),
      path,
    };
  });
}

// ─── Target Defaults ──────────────────────────────────────────────────────────

export function getTargetDefaults(tool: string): Record<string, string> {
  switch (tool) {
    case "cursor":
      return { rulesDir: ".cursor/rules" };
    case "codex":
      return { agentsFile: "AGENTS.md" };
    case "kiro":
      return { specsDir: ".kiro/specs", steeringDir: ".kiro/steering" };
    case "gemini":
      return { configFile: "GEMINI.md" };
    default:
      return {};
  }
}
