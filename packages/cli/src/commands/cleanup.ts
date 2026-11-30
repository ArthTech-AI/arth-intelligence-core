import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { sql } from "drizzle-orm";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  createDb,
  closeDb,
  listProjects,
  sessions,
  events,
  agents,
  toolScores,
  projects,
  patterns,
  agentScores,
  skillScores,
} from "@arth/engine";
import type { ArthGlobalConfig } from "@arth/shared";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";
const GLOBAL_CONFIG_PATH = path.join(os.homedir(), ".arth", "config.json");

export function registerCleanupCommand(program: Command): void {
  program
    .command("cleanup")
    .description("Remove all auto-created projects and associated data from the database")
    .option("--dry-run", "Show what would be deleted without actually deleting", false)
    .option("--yes", "Skip confirmation prompt (required to actually delete)", false)
    .action(async (opts: { dryRun: boolean; yes: boolean }) => {
      const spinner = ora("Connecting to database...").start();

      const { db, client } = createDb(DATABASE_URL);

      try {
        const allProjects = await listProjects(db);
        spinner.text = `Found ${allProjects.length} projects in database`;

        if (allProjects.length === 0) {
          spinner.info("No projects found in database — nothing to clean up");
          return;
        }

        // Show what will be deleted
        spinner.stop();
        console.log(chalk.cyan.bold("\n  Arth Cleanup\n"));
        console.log(chalk.yellow("  Projects to be removed:"));
        for (const p of allProjects) {
          console.log(
            chalk.dim(`    ${p.id.slice(0, 8)}  ${p.name}  ${p.path}`),
          );
        }
        console.log("");

        if (opts.dryRun) {
          console.log(chalk.dim("  [dry-run] No changes made."));
          console.log("");
          printReRegisterInstructions();
          return;
        }

        if (!opts.yes) {
          console.log(chalk.red.bold("  ⚠ This will permanently delete ALL projects, sessions, scores, and patterns."));
          console.log(chalk.yellow("  Run with --yes to confirm: arth cleanup --yes"));
          console.log("");
          return;
        }

        const deleteSpinner = ora("Deleting all data...").start();

        // Delete in dependency order (children before parents)
        // 1. Events (references sessions)
        await db.delete(events).where(sql`1=1`);
        // 2. Agents (references sessions)
        await db.delete(agents).where(sql`1=1`);
        // 3. Sessions (references projects)
        await db.delete(sessions).where(sql`1=1`);
        // 4. Tool scores
        await db.delete(toolScores).where(sql`1=1`);
        // 5. Agent scores
        await db.delete(agentScores).where(sql`1=1`);
        // 6. Skill scores
        await db.delete(skillScores).where(sql`1=1`);
        // 7. Patterns
        await db.delete(patterns).where(sql`1=1`);
        // 8. Projects
        await db.delete(projects).where(sql`1=1`);

        // Also clear projects from ~/.arth/config.json
        try {
          const raw = await fs.readFile(GLOBAL_CONFIG_PATH, "utf-8");
          const config = JSON.parse(raw) as ArthGlobalConfig;
          config.projects = [];
          await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
        } catch {
          // config.json doesn't exist or is invalid — skip
        }

        deleteSpinner.succeed(
          `Deleted ${allProjects.length} projects and all associated data`,
        );

        console.log("");
        printReRegisterInstructions();
      } finally {
        await closeDb(client);
      }
    });
}

function printReRegisterInstructions(): void {
  console.log(chalk.cyan("  Re-register your projects:"));
  console.log(chalk.dim("    arth add ~/arth"));
  console.log(chalk.dim("    arth add ~/my-project"));
  console.log(chalk.dim("    arth add ~/.claude-agents"));
  console.log("");
  console.log(chalk.cyan("  Then re-ingest:"));
  console.log(chalk.dim("    arth record all"));
  console.log("");
}
