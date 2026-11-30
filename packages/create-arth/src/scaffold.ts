import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import chalk from "chalk";
import ora from "ora";
import type { SetupResult } from "./prompts.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}

function resolveToolkitPath(): string | null {
  // 1. Check CLAUDE_AGENTS_PATH env var
  const envPath = process.env.CLAUDE_AGENTS_PATH;
  if (envPath && existsSync(envPath)) {
    return envPath;
  }

  // 2. Check default location ~/.claude-agents
  const defaultPath = join(homedir(), ".claude-agents");
  if (existsSync(defaultPath)) {
    return defaultPath;
  }

  return null;
}

function validateToolkit(toolkitPath: string): boolean {
  const manifestPath = join(toolkitPath, "portable.manifest");
  return existsSync(manifestPath);
}

interface ManifestMeta {
  version?: string;
}

function readManifest(toolkitPath: string): ManifestMeta | null {
  const manifestPath = join(toolkitPath, "portable.manifest");
  try {
    const content = readFileSync(manifestPath, "utf-8");
    const meta: ManifestMeta = {};
    for (const rawLine of content.split("\n")) {
      const line = rawLine.trim();
      if (!line || !line.startsWith("#")) continue;
      // Look for version comment like: # version: 1.2.3
      const versionMatch = line.match(/^#\s*version:\s*(\S+)/i);
      if (versionMatch) {
        meta.version = versionMatch[1];
        break;
      }
    }
    return meta;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main scaffold function
// ---------------------------------------------------------------------------

export interface ScaffoldResult {
  configPath: string;
  arthDir: string;
  toolkitPath: string | null;
}

export async function scaffold(config: SetupResult): Promise<ScaffoldResult> {
  const spinner = ora();
  const arthDir = join(homedir(), ".arth");

  // --- Create ~/.arth/ ---
  spinner.start("Creating Arth directory");
  ensureDir(arthDir);
  spinner.succeed("Created ~/.arth/");

  // --- Create ~/.arth/db/ ---
  spinner.start("Setting up database directory");
  ensureDir(join(arthDir, "db"));
  spinner.succeed("Created ~/.arth/db/");

  // --- Discover claude-agents toolkit ---
  spinner.start("Discovering claude-agents toolkit");
  const toolkitPath = resolveToolkitPath();
  let toolkitVersion: string | null = null;

  if (toolkitPath) {
    if (validateToolkit(toolkitPath)) {
      const manifest = readManifest(toolkitPath);
      if (manifest?.version) {
        toolkitVersion = manifest.version;
      }
      spinner.succeed(
        `Found toolkit at ${chalk.cyan(toolkitPath)}${toolkitVersion ? ` (v${toolkitVersion})` : ""}`,
      );
    } else {
      spinner.warn(
        `Found ${chalk.cyan(toolkitPath)} but portable.manifest is missing`,
      );
    }
  } else {
    spinner.warn(
      "claude-agents toolkit not found. Set CLAUDE_AGENTS_PATH or install to ~/.claude-agents",
    );
  }

  // --- Write config.json ---
  spinner.start("Writing configuration");
  const configData = {
    version: "0.1.0",
    createdAt: new Date().toISOString(),
    tools: config.tools,
    bundle: config.bundle,
    skills: config.skills,
    agents: config.agents,
    hooks: config.hooks,
    mode: config.mode,
    toolkit: {
      path: toolkitPath,
      version: toolkitVersion,
    },
    paths: {
      root: arthDir,
      db: join(arthDir, "db"),
      config: join(arthDir, "config.json"),
    },
  };

  const configPath = join(arthDir, "config.json");
  writeFileSync(configPath, JSON.stringify(configData, null, 2) + "\n");
  spinner.succeed(`Configuration written to ${chalk.cyan(configPath)}`);

  return {
    configPath,
    arthDir,
    toolkitPath,
  };
}
