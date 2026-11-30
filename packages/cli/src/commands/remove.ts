import { Command } from "commander";
import chalk from "chalk";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  DEFAULT_GLOBAL_CONFIG,
  ARTH_CONFIG_FILE,
  type ArthGlobalConfig,
} from "@arth/shared";
import { createDb, closeDb, deleteProject as dbDeleteProject } from "@arth/engine";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const GLOBAL_CONFIG_PATH = path.join(ARTH_DIR, "config.json");
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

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

/**
 * Remove toolkit symlinks from a project's .claude/ directory.
 * Only removes symlinks — never touches regular files (user-owned content).
 * Mirrors claude-agents' smart_sync approach: symlinks are toolkit-owned, regular files are user-owned.
 */
async function removeToolkitSymlinks(projectPath: string): Promise<number> {
  let removed = 0;
  const claudeDir = path.join(projectPath, ".claude");
  const subdirs = ["agents", "skills", "hooks"];

  for (const subdir of subdirs) {
    const dir = path.join(claudeDir, subdir);
    try {
      const entries = await fs.readdir(dir);
      for (const entry of entries) {
        const entryPath = path.join(dir, entry);
        const stat = await fs.lstat(entryPath);
        if (stat.isSymbolicLink()) {
          await fs.unlink(entryPath);
          console.log(chalk.dim(`  Removed symlink: .claude/${subdir}/${entry}`));
          removed++;
        }
      }
    } catch {
      // Directory doesn't exist — fine
    }
  }

  return removed;
}

export function registerRemoveCommand(program: Command): void {
  program
    .command("remove")
    .argument("<path>", "Path to the project directory")
    .description("Unregister a project from Arth")
    .option("--keep-config", "Keep the .arth.json file in the project")
    .option("--full", "Also remove toolkit symlinks from .claude/ directory")
    .action(async (projectArg: string, options: { keepConfig?: boolean; full?: boolean }) => {
      const projectPath = path.resolve(projectArg);
      const globalConfig = await loadGlobalConfig();

      // Find the project in global config
      const projectIdx = globalConfig.projects.findIndex(
        (p) => p.path === projectPath
      );

      if (projectIdx === -1) {
        console.error(
          chalk.red(`Project not found at: ${projectPath}`)
        );
        console.log(chalk.dim("Run `arth status` to see registered projects."));
        process.exit(1);
      }

      const project = globalConfig.projects[projectIdx];

      // Remove .arth.json from project (unless --keep-config)
      if (!options.keepConfig) {
        const arthConfigPath = path.join(projectPath, ARTH_CONFIG_FILE);
        try {
          await fs.unlink(arthConfigPath);
          console.log(chalk.dim(`  Removed ${ARTH_CONFIG_FILE}`));
        } catch {
          console.log(chalk.dim(`  No ${ARTH_CONFIG_FILE} to remove`));
        }
      }

      // With --full, remove toolkit symlinks from .claude/ (but never regular files)
      if (options.full) {
        const symlinkCount = await removeToolkitSymlinks(projectPath);
        if (symlinkCount > 0) {
          console.log(chalk.dim(`  Removed ${symlinkCount} toolkit symlinks`));
        } else {
          console.log(chalk.dim("  No toolkit symlinks to remove"));
        }
      }

      // Unregister from global config
      globalConfig.projects.splice(projectIdx, 1);
      await saveGlobalConfig(globalConfig);

      // Also remove from database
      try {
        const { db, client } = createDb(DATABASE_URL);
        try {
          await dbDeleteProject(db, project.id);
          console.log(chalk.dim("  Removed from database"));
        } finally {
          await closeDb(client);
        }
      } catch {
        console.log(chalk.yellow("  Database removal skipped (DB not available)"));
      }

      console.log(
        chalk.green(`Project "${project.name}" unregistered from Arth.`)
      );
      console.log(chalk.dim(`  Path: ${projectPath}`));
      if (!options.full) {
        console.log(
          chalk.dim("  Note: .claude/ directory was left intact. Use --full to also remove toolkit symlinks.")
        );
      }
    });
}
