import { Command } from "commander";
import chalk from "chalk";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DEFAULT_GLOBAL_CONFIG, type ArthGlobalConfig } from "@arth/shared";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const GLOBAL_CONFIG_PATH = path.join(ARTH_DIR, "config.json");

const VALID_KEYS = ["defaultMode", "apiPort", "dashboardPort", "toolkitPath"] as const;
type ConfigKey = (typeof VALID_KEYS)[number];

const VALID_MODES = ["guided", "autopilot"] as const;

async function loadGlobalConfig(): Promise<ArthGlobalConfig> {
  try {
    const raw = await fs.readFile(GLOBAL_CONFIG_PATH, "utf-8");
    return JSON.parse(raw) as ArthGlobalConfig;
  } catch {
    return { ...DEFAULT_GLOBAL_CONFIG, projects: [] };
  }
}

async function saveGlobalConfig(config: ArthGlobalConfig): Promise<void> {
  await fs.mkdir(ARTH_DIR, { recursive: true });
  await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
}

function isValidKey(key: string): key is ConfigKey {
  return (VALID_KEYS as readonly string[]).includes(key);
}

export function registerConfigCommand(program: Command): void {
  const configCmd = program
    .command("config")
    .description("View and edit global Arth configuration");

  // ── arth config show ────────────────────────────────────────────────────────

  configCmd
    .command("show")
    .description("Display current configuration")
    .action(async () => {
      const config = await loadGlobalConfig();

      console.log();
      console.log(chalk.cyan.bold("  ┌─────────────────────────────────────────────┐"));
      console.log(chalk.cyan.bold("  │") + chalk.bold.magenta("  ARTH CONFIG") + "                                " + chalk.cyan.bold("│"));
      console.log(chalk.cyan.bold("  └─────────────────────────────────────────────┘"));
      console.log();

      console.log(chalk.dim("  version:        ") + chalk.white(String(config.version)));
      console.log(chalk.dim("  toolkitPath:    ") + chalk.cyan(config.toolkitPath || chalk.yellow("(not set)")));
      console.log(chalk.dim("  defaultMode:    ") + chalk.cyan(config.defaultMode));
      console.log(chalk.dim("  apiPort:        ") + chalk.cyan(String(config.apiPort)));
      console.log(chalk.dim("  dashboardPort:  ") + chalk.cyan(String(config.dashboardPort)));
      console.log(chalk.dim("  projects:       ") + chalk.cyan(`${config.projects.length} registered`));
      console.log();
      console.log(chalk.dim(`  Config file: ${GLOBAL_CONFIG_PATH}`));
      console.log();
    });

  // ── arth config set <key> <value> ──────────────────────────────────────────

  configCmd
    .command("set")
    .argument("<key>", "Config key (defaultMode, apiPort, dashboardPort, toolkitPath)")
    .argument("<value>", "New value")
    .description("Set a configuration value")
    .action(async (key: string, value: string) => {
      // Validate the key
      if (!isValidKey(key)) {
        console.error(chalk.red(`Invalid config key: "${key}"`));
        console.log(chalk.dim(`  Valid keys: ${VALID_KEYS.join(", ")}`));
        process.exit(1);
      }

      const config = await loadGlobalConfig();

      // Type-check and assign based on key
      switch (key) {
        case "defaultMode": {
          if (!(VALID_MODES as readonly string[]).includes(value)) {
            console.error(chalk.red(`Invalid mode: "${value}"`));
            console.log(chalk.dim(`  Valid modes: ${VALID_MODES.join(", ")}`));
            process.exit(1);
          }
          config.defaultMode = value as "guided" | "autopilot";
          break;
        }

        case "apiPort":
        case "dashboardPort": {
          const port = Number(value);
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            console.error(chalk.red(`Invalid port: "${value}"`));
            console.log(chalk.dim("  Must be an integer between 1 and 65535."));
            process.exit(1);
          }
          config[key] = port;
          break;
        }

        case "toolkitPath": {
          const resolved = path.resolve(value);
          try {
            const stat = await fs.stat(resolved);
            if (!stat.isDirectory()) {
              console.error(chalk.red(`Not a directory: ${resolved}`));
              process.exit(1);
            }
          } catch {
            console.error(chalk.red(`Directory not found: ${resolved}`));
            process.exit(1);
          }
          config.toolkitPath = resolved;
          break;
        }
      }

      await saveGlobalConfig(config);

      console.log(chalk.green(`  ${key} set to `) + chalk.cyan(String(config[key])));
    });

  // ── arth config toolkit-path <path> ────────────────────────────────────────

  configCmd
    .command("toolkit-path")
    .argument("<path>", "Path to claude-agents toolkit")
    .description("Set the path to the claude-agents toolkit")
    .action(async (toolkitPathArg: string) => {
      const resolved = path.resolve(toolkitPathArg);

      // Verify the directory exists
      try {
        const stat = await fs.stat(resolved);
        if (!stat.isDirectory()) {
          console.error(chalk.red(`Not a directory: ${resolved}`));
          process.exit(1);
        }
      } catch {
        console.error(chalk.red(`Directory not found: ${resolved}`));
        process.exit(1);
      }

      // Verify portable.manifest exists
      const manifestPath = path.join(resolved, "portable.manifest");
      try {
        await fs.access(manifestPath);
      } catch {
        console.error(chalk.red(`No portable.manifest found at: ${resolved}`));
        console.log(chalk.dim("  Expected file: " + manifestPath));
        console.log(chalk.dim("  Is this the correct claude-agents toolkit path?"));
        process.exit(1);
      }

      // Count items in manifest for summary
      let agentCount = 0;
      let skillCount = 0;
      let hookCount = 0;
      try {
        const raw = await fs.readFile(manifestPath, "utf-8");
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          if (trimmed.startsWith("agent ")) agentCount++;
          else if (trimmed.startsWith("skill ") || trimmed.startsWith("skill-dir ")) skillCount++;
          else if (trimmed.startsWith("hook ")) hookCount++;
        }
      } catch {
        // Non-fatal — we already verified the file exists
      }

      const config = await loadGlobalConfig();
      config.toolkitPath = resolved;
      await saveGlobalConfig(config);

      console.log(chalk.green("  Toolkit path set."));
      console.log(chalk.dim(`  Path: ${resolved}`));
      console.log(chalk.dim(`  Found: ${agentCount} agents, ${skillCount} skills, ${hookCount} hooks`));
    });

  // ── arth config reset ──────────────────────────────────────────────────────

  configCmd
    .command("reset")
    .description("Reset configuration to defaults (keeps projects)")
    .action(async () => {
      const existing = await loadGlobalConfig();

      // Keep the projects array, reset everything else to defaults
      const reset: ArthGlobalConfig = {
        ...DEFAULT_GLOBAL_CONFIG,
        projects: existing.projects,
      };

      await saveGlobalConfig(reset);

      console.log(chalk.green("  Configuration reset to defaults."));
      console.log();
      console.log(chalk.dim("  toolkitPath:    ") + chalk.cyan(reset.toolkitPath || "(not set)"));
      console.log(chalk.dim("  defaultMode:    ") + chalk.cyan(reset.defaultMode));
      console.log(chalk.dim("  apiPort:        ") + chalk.cyan(String(reset.apiPort)));
      console.log(chalk.dim("  dashboardPort:  ") + chalk.cyan(String(reset.dashboardPort)));
      console.log(chalk.dim("  projects:       ") + chalk.cyan(`${reset.projects.length} kept`));
      console.log();
    });
}
