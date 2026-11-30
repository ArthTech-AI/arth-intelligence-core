import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { checkbox } from "@inquirer/prompts";
import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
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
import { startServices } from "./start.js";
import { composeUp, describeRefusal } from "./compose-loopback.js";
import { fileURLToPath } from "node:url";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const GLOBAL_CONFIG_PATH = path.join(ARTH_DIR, "config.json");
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// ─── Category / tool definitions ─────────────────────────────────────────────

const CATEGORIES = [
  { name: "core",        label: "Core (required)",      desc: "Sync, scanner, exploration, auto-update hook",                         default: true,  required: true },
  { name: "strategy",    label: "Strategy & Design",    desc: "Architect, code-review, design-studio, PM, GTM agents",                default: true  },
  { name: "development", label: "Development",          desc: "Frontend, backend, ops agents + planning, implement, PR, issue skills", default: true  },
  { name: "quality",     label: "Quality Assurance",    desc: "QA orchestrator, E2E, challenger, promoter + QA skills",               default: true  },
  { name: "operations",  label: "Operations",           desc: "SRE agent + SRE, restart, discord-ops skills",                         default: true  },
  { name: "hooks",       label: "Hooks",                desc: "Triage router (cost delegation) + git worktree sync",                  default: true  },
  { name: "guardrails",  label: "Guardrails",           desc: "Safety guards, auto-lint, test summaries, deploy checks",              default: true  },
  { name: "superpowers", label: "Superpowers",          desc: "Advanced operations + deep explore",                                   default: false },
  { name: "railway",     label: "Railway",              desc: "Railway deployment skills",                                            default: false },
];

const AI_TOOLS = [
  { name: "cursor", label: "Cursor" },
  { name: "codex",  label: "Codex (OpenAI)" },
  { name: "kiro",   label: "Kiro (AWS)" },
  { name: "gemini", label: "Gemini" },
];

/** Map user-facing short names to canonical ToolName values used in DB/engine */
const TOOL_NAME_CANONICAL: Record<string, string> = {
  codex: "codex-cli",
  gemini: "gemini-cli",
  cursor: "cursor",
  kiro: "kiro",
};

export function canonicalToolName(name: string): string {
  return TOOL_NAME_CANONICAL[name] ?? name;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

export function discoverToolkitPath(globalConfig: ArthGlobalConfig): string | null {
  if (globalConfig.toolkitPath) return globalConfig.toolkitPath;
  const envPath = process.env.CLAUDE_AGENTS_PATH;
  if (envPath) return envPath;
  return path.join(os.homedir(), ".claude-agents");
}

// ─── JSON summary type emitted by install.sh --json-output ───────────────────

export interface InstallJsonSummary {
  status: string;
  mode: string;
  target: string;
  stats: { created: number; updated: number; skipped: number; errors: number };
  categories: string;
  configPath: string;
}

export function parseInstallOutput(output: string): InstallJsonSummary | null {
  const lines = output.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("{")) {
      try {
        return JSON.parse(line) as InstallJsonSummary;
      } catch {
        // keep searching upward
      }
    }
  }
  return null;
}

// ─── Setup Command ────────────────────────────────────────────────────────────

export function registerSetupCommand(program: Command): void {
  program
    .command("setup")
    .argument("[path]", "Path to the project directory", ".")
    .description("One-shot project setup: toolkit + multi-engine + dashboard")
    .option("--categories <list>", "Comma-separated categories to install (non-interactive)")
    .option("--tools <list>", "Comma-separated AI tools to translate to (cursor,codex,kiro,gemini)")
    .option("--quick", "Quick start with all default categories, no prompts")
    .action(async (projectArg: string, options: { categories?: string; tools?: string; quick?: boolean }) => {
      const projectPath = path.resolve(projectArg);

      // ── Step 1: Validate ──────────────────────────────────────────────────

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

      const nodeMajor = parseInt(process.version.slice(1).split(".")[0], 10);
      if (nodeMajor < 22) {
        console.warn(chalk.yellow(`  Warning: Node ${process.version} detected. Arth recommends Node 22+.`));
      }

      const gitCheck = spawnSync("git", ["--version"], { encoding: "utf-8" });
      if (gitCheck.status !== 0) {
        console.warn(chalk.yellow("  Warning: git not found. Some features may not work."));
      }

      console.log(chalk.bold("Arth Setup"));
      console.log(chalk.dim(`  Project: ${projectPath}`));

      // ── Step 1b: Ensure database is running ─────────────────────────────

      let dbReachable = false;
      try {
        const { client: testClient } = createDb(DATABASE_URL);
        await testClient`SELECT 1`;
        await closeDb(testClient);
        dbReachable = true;
      } catch {
        // DB not reachable — try starting Docker Compose
        // fileURLToPath: URL.pathname keeps %20 for a repo path with a space.
        const arthRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
        const composePath = path.join(arthRoot, "docker-compose.yml");
        try {
          await fs.access(composePath);
          const dbSpinner = ora("Starting database (docker compose up -d)...").start();
          let refused = false;
          try {
            // Same loopback gate as every other `up -d` (compose-loopback.ts).
            const started = composeUp([composePath], {
              stdio: "pipe",
              timeout: 30_000,
              onRefuse: (c) => {
                refused = true;
                dbSpinner.fail(`Not starting the dev database: ${describeRefusal(c)}`);
              },
            });
            if (!started) throw new Error("refused");
            // Wait for Postgres to be ready
            for (let i = 0; i < 10; i++) {
              try {
                const { client: retryClient } = createDb(DATABASE_URL);
                await retryClient`SELECT 1`;
                await closeDb(retryClient);
                dbReachable = true;
                break;
              } catch {
                await new Promise((r) => setTimeout(r, 1000));
              }
            }
            if (dbReachable) {
              dbSpinner.succeed("Database running");
            } else {
              dbSpinner.fail("Database started but not reachable yet — continuing anyway");
            }
          } catch {
            if (!refused) dbSpinner.fail("Could not start database (is Docker running?)");
          }
        } catch {
          console.log(chalk.yellow("  Database not reachable and docker-compose.yml not found"));
        }
      }

      // ── Step 2: Detect ────────────────────────────────────────────────────

      const globalConfig = await loadGlobalConfig();
      const toolkitPath = discoverToolkitPath(globalConfig);
      const installScript = toolkitPath ? path.join(toolkitPath, "install.sh") : null;
      let toolkitFound = false;

      if (installScript) {
        try {
          await fs.access(installScript);
          toolkitFound = true;
          console.log(chalk.dim(`  Toolkit: ${toolkitPath}`));
        } catch {
          console.log(chalk.yellow(`  Toolkit not found at ${toolkitPath} — skipping toolkit installation`));
        }
      }

      const gitRemote = detectGitRemote(projectPath);
      if (gitRemote) {
        console.log(chalk.dim(`  Git remote: ${gitRemote}`));
      }

      const existing = globalConfig.projects.find(
        (p) =>
          p.path === projectPath ||
          (gitRemote && p.gitRemote && p.gitRemote === gitRemote),
      );
      if (existing) {
        console.log(chalk.yellow(`Project "${existing.name}" is already registered at ${existing.path}`));
        console.log(chalk.dim("Use `arth remove` first if you want to re-register."));
        return;
      }

      // ── Step 3: Select categories + tools ────────────────────────────────

      let selectedCategories: string[];
      let selectedTools: string[];

      if (options.quick) {
        // Quick start: all default categories, no tool translations
        selectedCategories = CATEGORIES.filter((c) => c.default).map((c) => c.name);
        selectedTools = options.tools
          ? options.tools.split(",").map((t) => t.trim()).filter(Boolean)
          : [];
        console.log(chalk.dim(`  Mode: quick start (${selectedCategories.join(", ")})`));
      } else if (options.categories || options.tools) {
        // Non-interactive: use provided flags
        selectedCategories = options.categories
          ? options.categories.split(",").map((c) => c.trim()).filter(Boolean)
          : CATEGORIES.filter((c) => c.default).map((c) => c.name);
        selectedTools = options.tools
          ? options.tools.split(",").map((t) => t.trim()).filter(Boolean)
          : [];
        if (options.categories) console.log(chalk.dim(`  Categories: ${selectedCategories.join(", ")}`));
        if (options.tools) console.log(chalk.dim(`  Tools: ${selectedTools.join(", ")}`));
      } else {
        // Interactive: prompt with inquirer checkboxes
        console.log("");

        selectedCategories = await checkbox({
          message: "Which categories would you like to install?",
          choices: CATEGORIES.map((c) => ({
            name: `${c.label} — ${c.desc}`,
            value: c.name,
            checked: c.default,
            disabled: c.required ? "(required)" : false,
          })),
        });

        // Always include core (required)
        if (!selectedCategories.includes("core")) {
          selectedCategories.unshift("core");
        }

        selectedTools = await checkbox({
          message: "Translate toolkit to other AI tools? (optional)",
          choices: AI_TOOLS.map((t) => ({
            name: t.label,
            value: t.name,
            checked: false,
          })),
        });

        console.log("");
      }

      // ── Step 4: install.sh ────────────────────────────────────────────────

      let installSummary: InstallJsonSummary | null = null;

      if (toolkitFound && installScript) {
        const cats = selectedCategories.join(",");
        const cmd = `bash "${installScript}" --categories "${cats}" --json-output "${projectPath}"`;

        try {
          const installSpinner = ora("Running install.sh...").start();
          const result = execSync(cmd, {
            encoding: "utf-8",
            timeout: 120_000,
            stdio: ["inherit", "pipe", "inherit"],
          });
          installSpinner.succeed("Toolkit installed");
          installSummary = parseInstallOutput(result);
        } catch (err: unknown) {
          const execErr = err as { stdout?: string };
          if (execErr.stdout) {
            installSummary = parseInstallOutput(execErr.stdout);
          }
          if (!installSummary) {
            console.log(chalk.yellow("  Toolkit installation failed or was skipped"));
          }
        }
      }

      // ── Step 5: clade sync ────────────────────────────────────────────────

      if (selectedTools.length > 0) {
        const cladeConfig = {
          version: 1,
          toolkitPath: toolkitPath ?? undefined,
          tools: selectedTools,
          agents: [],
          skills: [],
          hooks: [],
          targets: Object.fromEntries(selectedTools.map((t) => [t, {}])),
        };

        await fs.writeFile(
          path.join(projectPath, ".clade.json"),
          JSON.stringify(cladeConfig, null, 2) + "\n"
        );
        console.log(chalk.dim(`  Wrote .clade.json for tools: ${selectedTools.join(", ")}`));

        try {
          const syncSpinner = ora("Running clade sync...").start();
          // Resolve clade binary relative to this CLI package (monorepo sibling)
          const cladeBin = path.resolve(
            path.dirname(new URL(import.meta.url).pathname),
            "../../clade/dist/index.js",
          );
          execSync(`node "${cladeBin}" sync`, {
            cwd: projectPath,
            stdio: "inherit",
            timeout: 60_000,
          });
          syncSpinner.succeed("clade sync complete");
        } catch {
          console.log(chalk.yellow("  clade sync skipped (clade not available or failed)"));
        }
      }

      // ── Step 6: Register ──────────────────────────────────────────────────

      const projectName = path.basename(projectPath);

      const arthConfigPath = path.join(projectPath, ARTH_CONFIG_FILE);
      try {
        await fs.access(arthConfigPath);
        console.log(chalk.dim("  .arth.json already exists — keeping existing config"));
      } catch {
        const projectConfig: ArthProjectConfig = { ...DEFAULT_PROJECT_CONFIG };
        await fs.writeFile(arthConfigPath, JSON.stringify(projectConfig, null, 2) + "\n");
        console.log(chalk.dim("  Created .arth.json"));
      }

      const projectId = crypto.randomUUID();
      const project: RegisteredProject = {
        id: projectId,
        name: projectName,
        path: projectPath,
        gitRemote: gitRemote ?? undefined,
        addedAt: new Date().toISOString(),
      };

      globalConfig.projects.push(project);

      if (!globalConfig.toolkitPath && toolkitPath && toolkitFound) {
        globalConfig.toolkitPath = toolkitPath;
      }

      await saveGlobalConfig(globalConfig);

      try {
        const { db, client } = createDb(DATABASE_URL);
        try {
          await dbCreateProject(db, {
            id: projectId,
            name: projectName,
            path: projectPath,
            gitRemote: gitRemote ?? undefined,
            config: {
              version: 1,
              tools: ["claude-code", ...selectedTools.map(canonicalToolName).filter((t) => t !== "claude-code")],
              skills: [],
              agents: [],
              hooks: [],
              mode: "guided",
            },
          });
          console.log(chalk.dim("  Registered in database"));
        } finally {
          await closeDb(client);
        }
      } catch {
        console.log(chalk.yellow("  Database registration skipped (DB not available)"));
      }

      // ── Step 7: Summary ───────────────────────────────────────────────────

      console.log("");
      console.log(chalk.green.bold(`✓ Project "${projectName}" set up successfully!`));
      console.log("");

      if (installSummary) {
        const { created, updated } = installSummary.stats;
        console.log(`  Toolkit: ${chalk.cyan(String(created))} created, ${chalk.cyan(String(updated))} updated`);
        if (installSummary.categories) {
          console.log(chalk.dim(`  Categories: ${installSummary.categories}`));
        }
      } else if (toolkitFound) {
        console.log("  Toolkit: installed via install.sh");
      }

      if (selectedTools.length > 0) {
        const toolLabels = selectedTools
          .map((t) => AI_TOOLS.find((a) => a.name === t)?.label ?? t)
          .join(", ");
        console.log(`  Tools: ${chalk.cyan(toolLabels)} translations synced`);
      }

      console.log(`  Dashboard: Registered at ${chalk.dim("~/.arth/config.json")}`);

      // ── Step 8: Auto-start engine + dashboard ──────────────────────────
      console.log("");
      await startServices();

      console.log("");
      console.log(chalk.bold("Next steps:"));
      console.log("  claude                 Start Claude Code");
      console.log("  arth status            Check project status");
      if (selectedTools.length === 0) {
        console.log("  arth setup --tools cursor,codex   Sync to other AI tools");
      } else {
        console.log("  clade sync             Re-sync translations");
      }
    });
}
