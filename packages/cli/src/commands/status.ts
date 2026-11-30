import { Command } from "commander";
import chalk from "chalk";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DEFAULT_GLOBAL_CONFIG, type ArthGlobalConfig } from "@arth/shared";
import { createDb, closeDb, listProjects, listSessions } from "@arth/engine";
import { installedComposeFiles, warnIfComposeExposed } from "./compose-loopback.js";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const GLOBAL_CONFIG_PATH = path.join(ARTH_DIR, "config.json");
const PID_FILE = path.join(ARTH_DIR, "arth.pid");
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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface PidRecord {
  enginePid: number;
  dashboardPid: number;
  startedAt: string;
}

export function registerStatusCommand(program: Command): void {
  program
    .command("status")
    .description("Show status of all registered projects")
    .action(async () => {
      const config = await loadGlobalConfig();

      // Print header
      console.log();
      console.log(chalk.cyan.bold("  ┌─────────────────────────────────────────────┐"));
      console.log(chalk.cyan.bold("  │") + chalk.bold.magenta("  ARTH STATUS") + "                                " + chalk.cyan.bold("│"));
      console.log(chalk.cyan.bold("  └─────────────────────────────────────────────┘"));
      console.log();

      // ── Service Health ──────────────────────────────────────────────
      console.log(chalk.bold("  SERVICES"));
      console.log(chalk.dim("  " + "─".repeat(60)));

      // Database
      let dbOk = false;
      let dbSessionCount = 0;
      let dbProjectCount = 0;
      try {
        const { db, client } = createDb(DATABASE_URL);
        try {
          const dbProjects = await listProjects(db);
          dbProjectCount = dbProjects.length;
          for (const p of dbProjects) {
            const sessions = await listSessions(db, p.id);
            dbSessionCount += sessions.length;
          }
          dbOk = true;
        } finally {
          await closeDb(client);
        }
      } catch {
        // DB not reachable
      }

      if (dbOk) {
        console.log(`  ${chalk.green("●")} Database    ${chalk.green("running")} ${chalk.dim(`(postgres:5433, ${dbProjectCount} projects, ${dbSessionCount} sessions)`)}`);
      } else {
        console.log(`  ${chalk.red("●")} Database    ${chalk.red("not reachable")} ${chalk.dim("(run: cd ~/arth && docker compose up -d)")}`);
      }

      // Engine + Dashboard from PID file
      let engineAlive = false;
      let dashboardAlive = false;
      let startedAt = "";
      try {
        const pidRaw = await fs.readFile(PID_FILE, "utf-8");
        const pidRecord = JSON.parse(pidRaw) as PidRecord;
        engineAlive = isProcessAlive(pidRecord.enginePid);
        dashboardAlive = isProcessAlive(pidRecord.dashboardPid);
        startedAt = pidRecord.startedAt;
      } catch {
        // No PID file
      }

      if (engineAlive) {
        console.log(`  ${chalk.green("●")} Engine      ${chalk.green("running")} ${chalk.dim(`(port ${config.apiPort}, auto-ingest every 60s)`)}`);
      } else {
        console.log(`  ${chalk.red("●")} Engine      ${chalk.red("not running")} ${chalk.dim("(run: arth start)")}`);
      }

      if (dashboardAlive) {
        console.log(`  ${chalk.green("●")} Dashboard   ${chalk.green("running")} ${chalk.dim(`(http://localhost:${config.dashboardPort})`)}`);
      } else {
        console.log(`  ${chalk.red("●")} Dashboard   ${chalk.red("not running")} ${chalk.dim("(run: arth start)")}`);
      }

      if (startedAt) {
        const ago = Math.round((Date.now() - new Date(startedAt).getTime()) / 60000);
        console.log(chalk.dim(`  Started ${ago}m ago`));
      }

      // Docker install (~/.arthai) published on every interface → loud warning.
      warnIfComposeExposed(installedComposeFiles());

      console.log();

      // ── Global info ─────────────────────────────────────────────────
      console.log(chalk.dim("  Toolkit: ") + chalk.cyan(config.toolkitPath || "not set"));
      console.log(chalk.dim("  Mode:    ") + chalk.cyan(config.defaultMode));
      console.log();

      // ── Projects ────────────────────────────────────────────────────
      if (config.projects.length === 0) {
        console.log(chalk.yellow("  No projects registered."));
        console.log(chalk.dim("  Run `arth add <path>` to register a project.\n"));
        return;
      }

      console.log(chalk.bold("  PROJECTS"));
      console.log(chalk.dim("  " + "─".repeat(60)));

      for (const project of config.projects) {
        let exists = true;
        try {
          await fs.access(project.path);
        } catch {
          exists = false;
        }

        const inDb = dbOk && dbProjectCount > 0;
        const statusIcon = exists ? chalk.green("●") : chalk.red("●");
        const statusText = exists
          ? (inDb ? chalk.green("OK (config + DB)") : chalk.yellow("config only — DB missing"))
          : chalk.red("MISSING");

        console.log(`  ${statusIcon} ${chalk.bold(project.name)}`);
        console.log(chalk.dim(`    Path: ${project.path}`));
        console.log(chalk.dim(`    Status: `) + statusText);
        console.log(chalk.dim(`    Added: ${new Date(project.addedAt).toLocaleDateString()}`));
        console.log();
      }

      console.log(chalk.dim("  " + "─".repeat(60)));
      console.log(chalk.dim(`  ${config.projects.length} project(s) registered`));
      console.log();
    });
}
