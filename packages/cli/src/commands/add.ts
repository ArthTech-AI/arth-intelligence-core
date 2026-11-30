import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import {
  DEFAULT_PROJECT_CONFIG,
  DEFAULT_GLOBAL_CONFIG,
  ARTH_CONFIG_FILE,
  type ArthGlobalConfig,
  type ArthProjectConfig,
  type RegisteredProject,
} from "@arth/shared";
import { createDb, closeDb, createProject as dbCreateProject } from "@arth/engine";
import { detectGitRemote } from "../utils.js";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const GLOBAL_CONFIG_PATH = path.join(ARTH_DIR, "config.json");
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// ─── Global Config Helpers ────────────────────────────────────────────────────

async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

async function loadGlobalConfig(): Promise<ArthGlobalConfig> {
  try {
    const raw = await fs.readFile(GLOBAL_CONFIG_PATH, "utf-8");
    return JSON.parse(raw) as ArthGlobalConfig;
  } catch {
    return { ...DEFAULT_GLOBAL_CONFIG, projects: [] };
  }
}

async function saveGlobalConfig(config: ArthGlobalConfig): Promise<void> {
  await ensureDir(ARTH_DIR);
  await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
}

// ─── Toolkit Discovery ───────────────────────────────────────────────────────

function discoverToolkitPath(globalConfig: ArthGlobalConfig): string | null {
  // 1. Global config has an explicit path
  if (globalConfig.toolkitPath) {
    return globalConfig.toolkitPath;
  }

  // 2. Environment variable
  const envPath = process.env.CLAUDE_AGENTS_PATH;
  if (envPath) {
    return envPath;
  }

  // 3. Default: ~/.claude-agents
  const defaultPath = path.join(os.homedir(), ".claude-agents");
  return defaultPath;
}

// ─── Register Command ─────────────────────────────────────────────────────────

export function registerAddCommand(program: Command): void {
  program
    .command("add")
    .argument("<path>", "Path to the project directory")
    .description("Register a project with Arth")
    .option("-b, --bundle <name>", "Skill bundle to install (e.g. 'Full Stack', 'Minimal')")
    .action(async (projectArg: string, options: { bundle?: string }) => {
      const projectPath = path.resolve(projectArg);

      // Verify project exists
      try {
        const stat = await fs.stat(projectPath);
        if (!stat.isDirectory()) {
          console.error(chalk.red(`Not a directory: ${projectPath}`));
          process.exit(1);
        }
      } catch {
        console.error(chalk.red(`Directory not found: ${projectPath}`));
        process.exit(1);
      }

      const projectName = path.basename(projectPath);

      // Detect git remote
      const gitRemote = detectGitRemote(projectPath);
      if (gitRemote) {
        console.log(chalk.dim(`  Git remote: ${gitRemote}`));
      }

      // Check if already registered (by path OR git remote)
      const globalConfig = await loadGlobalConfig();
      const existing = globalConfig.projects.find(
        (p) =>
          p.path === projectPath ||
          (gitRemote && p.gitRemote && p.gitRemote === gitRemote),
      );
      if (existing) {
        console.log(
          chalk.yellow(
            `Project "${existing.name}" is already registered at ${existing.path}`
          )
        );
        console.log(chalk.dim("Use `arth remove` first if you want to re-register."));
        return;
      }

      // Create .arth.json in the project
      const arthConfigPath = path.join(projectPath, ARTH_CONFIG_FILE);
      try {
        await fs.access(arthConfigPath);
        console.log(chalk.dim("  .arth.json already exists — keeping existing config"));
      } catch {
        const projectConfig: ArthProjectConfig = { ...DEFAULT_PROJECT_CONFIG };
        await fs.writeFile(
          arthConfigPath,
          JSON.stringify(projectConfig, null, 2) + "\n"
        );
        console.log(chalk.dim("  Created .arth.json"));
      }

      // Discover toolkit
      const toolkitPath = discoverToolkitPath(globalConfig);
      let toolkitFound = false;

      if (toolkitPath) {
        const installScript = path.join(toolkitPath, "install.sh");
        try {
          await fs.access(installScript);
          toolkitFound = true;
          console.log(chalk.dim(`  Toolkit: ${toolkitPath}`));
        } catch {
          console.log(chalk.yellow(`  Toolkit not found at ${toolkitPath} — skipping installation`));
        }
      }

      // Register project in global config
      const projectId = crypto.randomUUID();
      const project: RegisteredProject = {
        id: projectId,
        name: projectName,
        path: projectPath,
        gitRemote: gitRemote ?? undefined,
        addedAt: new Date().toISOString(),
      };

      globalConfig.projects.push(project);

      // If this is the first project, also set toolkit path
      if (!globalConfig.toolkitPath && toolkitPath && toolkitFound) {
        globalConfig.toolkitPath = toolkitPath;
      }

      await saveGlobalConfig(globalConfig);

      // Also write to PostgreSQL database
      try {
        const { db, client } = createDb(DATABASE_URL);
        try {
          await dbCreateProject(db, {
            id: projectId,
            name: projectName,
            path: projectPath,
            gitRemote: gitRemote ?? undefined,
            config: { version: 1, tools: ["claude-code"], skills: [], agents: [], hooks: [], mode: "guided" },
          });
          console.log(chalk.dim("  Registered in database"));
        } finally {
          await closeDb(client);
        }
      } catch (err) {
        console.log(chalk.yellow("  Database registration skipped (DB not available)"));
      }

      // Delegate toolkit installation to install.sh (canonical symlink owner)
      if (toolkitPath && toolkitFound) {
        const installScript = path.join(toolkitPath, "install.sh");
        try {
          const spinner = ora("Installing toolkit via install.sh...").start();
          execSync(`bash "${installScript}" --sync-from-config "${projectPath}"`, {
            stdio: "inherit",
            timeout: 60_000,
          });
          spinner.succeed("Toolkit installed via install.sh");
        } catch {
          console.log(chalk.yellow("  Toolkit sync skipped (install.sh not available or failed)"));
        }
      }

      // Summary
      console.log("");
      console.log(
        chalk.green.bold(`Project "${projectName}" registered.`) +
          (toolkitFound ? " Toolkit installed via install.sh." : "")
      );
      console.log(chalk.dim(`  Path: ${projectPath}`));
      if (gitRemote) {
        console.log(chalk.dim(`  Remote: ${gitRemote}`));
      }
      console.log(chalk.dim(`  Config: ${path.join(projectPath, ARTH_CONFIG_FILE)}`));
    });
}
