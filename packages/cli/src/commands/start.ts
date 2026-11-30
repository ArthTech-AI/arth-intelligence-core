import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { spawn, execSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import {
  DEFAULT_GLOBAL_CONFIG,
  HOST_BIND_VARS,
  containerClaimWarning,
  hostBindRefusal,
  type ArthGlobalConfig,
} from "@arth/shared";
import { createDb, closeDb, listProjects, createProject as dbCreateProject } from "@arth/engine";
import { detectGitRemote } from "../utils.js";
import { installedComposeFiles, warnIfComposeExposed } from "./compose-loopback.js";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const CONFIG_PATH = path.join(ARTH_DIR, "config.json");
const PID_FILE = path.join(ARTH_DIR, "arth.pid");
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

interface PidRecord {
  enginePid: number;
  dashboardPid: number;
  startedAt: string;
}

async function loadGlobalConfig(): Promise<ArthGlobalConfig> {
  try {
    const raw = await fs.readFile(CONFIG_PATH, "utf-8");
    return JSON.parse(raw) as ArthGlobalConfig;
  } catch {
    return { ...DEFAULT_GLOBAL_CONFIG };
  }
}

async function ensureArthDir(): Promise<void> {
  await fs.mkdir(ARTH_DIR, { recursive: true });
}

/**
 * Sync projects from ~/.arth/config.json into the database.
 * If a project exists in config but not in DB, re-insert it.
 * This ensures data survives DB wipes, cleanup, or volume recreation.
 */
async function syncProjectsToDb(config: ArthGlobalConfig): Promise<void> {
  if (config.projects.length === 0) return;

  const spinner = ora("Syncing projects to database...").start();
  try {
    const { db, client } = createDb(DATABASE_URL);
    try {
      const dbProjects = await listProjects(db);
      const dbIds = new Set(dbProjects.map((p) => p.id));
      const dbPaths = new Set(dbProjects.map((p) => p.path));

      let synced = 0;
      for (const project of config.projects) {
        if (dbIds.has(project.id) || dbPaths.has(project.path)) continue;

        const gitRemote = project.gitRemote ?? detectGitRemote(project.path) ?? undefined;
        await dbCreateProject(db, {
          id: project.id,
          name: project.name,
          path: project.path,
          gitRemote,
          config: {
            version: 1,
            tools: ["claude-code"],
            skills: [],
            agents: [],
            hooks: [],
            mode: "guided",
          },
        });
        synced++;
      }

      if (synced > 0) {
        spinner.succeed(`Synced ${synced} project(s) to database`);
      } else {
        spinner.succeed("Projects in sync");
      }
    } finally {
      await closeDb(client);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    spinner.warn(`Could not sync projects to DB: ${message}`);
  }
}

export async function startServices(options?: { engineOnly?: boolean; dashboardOnly?: boolean; force?: boolean }): Promise<void> {
  const opts = options ?? {};
  // R7: a non-loopback ENGINE_HOST / ARTH_DASHBOARD_HOST outside the Docker image refuses to start.
  const refusals = HOST_BIND_VARS.map((v) => hostBindRefusal(v, process.env)).filter((m): m is string => m !== null);
  if (refusals.length > 0) {
    for (const m of refusals) console.error(chalk.red.bold(`✗ ${m}`));
    process.exit(1);
  }
  const claim = containerClaimWarning(process.env, existsSync);
  if (claim) console.error(chalk.yellow.bold(`⚠ ${claim}`));
  await ensureArthDir();
  warnIfComposeExposed(installedComposeFiles());

  // --force: kill existing processes and clean up stale PIDs before starting
  if (opts.force) {
    try {
      const existing = JSON.parse(await fs.readFile(PID_FILE, "utf-8")) as PidRecord;
      if (existing.enginePid && isProcessAlive(existing.enginePid)) {
        process.kill(existing.enginePid, "SIGTERM");
        console.log(chalk.dim(`  Force-killed engine (PID ${existing.enginePid})`));
      }
      if (existing.dashboardPid && isProcessAlive(existing.dashboardPid)) {
        process.kill(existing.dashboardPid, "SIGTERM");
        console.log(chalk.dim(`  Force-killed dashboard (PID ${existing.dashboardPid})`));
      }
      // Kill orphaned next dev processes
      try {
        execSync('pkill -f "next dev" 2>/dev/null || true', { timeout: 5000 });
      } catch { /* ignore */ }
      await fs.unlink(PID_FILE).catch(() => {});
      // Brief pause for ports to be released
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } catch {
      // No PID file — clean stale state anyway
      await fs.unlink(PID_FILE).catch(() => {});
    }
  }

  // Check if already running (skip if --force already handled it)
  if (!opts.force) {
    try {
      const existing = JSON.parse(await fs.readFile(PID_FILE, "utf-8")) as PidRecord;
      const engineAlive = isProcessAlive(existing.enginePid);
      const dashboardAlive = isProcessAlive(existing.dashboardPid);

      if (engineAlive || dashboardAlive) {
        console.log(chalk.yellow("Arth is already running."));
        if (engineAlive) {
          console.log(chalk.dim(`  Engine PID: ${existing.enginePid}`));
        }
        if (dashboardAlive) {
          console.log(chalk.dim(`  Dashboard PID: ${existing.dashboardPid}`));
        }
        console.log(chalk.dim(`  Started: ${existing.startedAt}`));
        console.log(chalk.dim("\nRun `arth stop` first, or use `arth start --force` to force restart."));
        return;
      } else {
        // Stale PID file — clean it up
        await fs.unlink(PID_FILE).catch(() => {});
      }
    } catch {
      // No PID file or invalid — continue with startup
    }
  }

  const config = await loadGlobalConfig();

  // Health check: verify postgres is reachable before starting services
  const dbSpinner = ora("Checking database connectivity...").start();
  try {
    const { db, client } = createDb(DATABASE_URL);
    await listProjects(db); // quick query to verify connectivity
    await closeDb(client);
    dbSpinner.succeed("Database connected");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    dbSpinner.fail(chalk.red("Database unreachable"));
    console.error(chalk.dim(`  ${message}`));
    console.log(chalk.yellow("\n  Ensure PostgreSQL is running. Check DATABASE_URL or run:"));
    console.log(chalk.dim("  docker compose up -d db\n"));
    return;
  }

  // Auto-sync: ensure all config.json projects exist in the database
  await syncProjectsToDb(config);

  const pids: Partial<PidRecord> = { startedAt: new Date().toISOString() };

  // Start engine (arth-mcp MCP server process)
  if (!opts.dashboardOnly) {
    const engineSpinner = ora("Starting Arth engine...").start();
    try {
      // Resolve arth-mcp binary relative to this CLI package
      const mcpBin = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        "../../mcp/dist/index.js",
      );

      const engineProcess = spawn("node", [mcpBin], {
        stdio: "ignore",
        detached: true,
        env: {
          ...process.env,
          ARTH_API_PORT: String(config.apiPort),
        },
      });

      engineProcess.unref();
      pids.enginePid = engineProcess.pid;
      engineSpinner.succeed(
        chalk.green(`Engine running (MCP server PID: ${engineProcess.pid})`)
      );
    } catch (err) {
      engineSpinner.fail(chalk.red("Failed to start engine"));
      const message = err instanceof Error ? err.message : String(err);
      console.error(chalk.dim(`  ${message}`));

      if (message.includes("Cannot find module") || message.includes("ENOENT")) {
        console.log(
          chalk.yellow(
            "\n  The @arth/mcp package is not built yet."
          )
        );
        console.log(
          chalk.dim("  Run `pnpm build` from the monorepo root first.\n")
        );
      }
      return;
    }
  }

  // Start dashboard
  if (!opts.engineOnly) {
    const dashSpinner = ora("Starting dashboard...").start();
    try {
      // Resolve the dashboard package path
      const dashboardDir = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        "../../dashboard"
      );

      // Validate .next cache — wipe if corrupted
      try {
        const runtimePath = path.join(dashboardDir, ".next", "server", "webpack-runtime.js");
        await fs.access(runtimePath);
      } catch {
        // Missing or inaccessible — wipe .next to force clean build
        try {
          await fs.rm(path.join(dashboardDir, ".next"), { recursive: true, force: true });
        } catch { /* ignore */ }
      }

      // Spawn `next dev` as a child process — loopback only (a non-loopback
      // ARTH_DASHBOARD_HOST was refused above). `||`, so "" stays loopback.
      const dashboardHost = process.env.ARTH_DASHBOARD_HOST || "127.0.0.1";
      const dashProcess = spawn("npx", ["next", "dev", "-H", dashboardHost, "-p", String(config.dashboardPort)], {
        cwd: dashboardDir,
        stdio: "ignore",
        detached: true,
        env: {
          ...process.env,
          ARTH_API_PORT: String(config.apiPort),
        },
      });

      dashProcess.unref();
      pids.dashboardPid = dashProcess.pid;

      // Wait up to 10s for dashboard port to become available
      const port = config.dashboardPort;
      const portReady = await waitForPort(port, 10000);
      if (portReady) {
        dashSpinner.succeed(
          chalk.green(`Dashboard at http://localhost:${port}`)
        );
      } else {
        dashSpinner.warn(
          chalk.yellow(`Dashboard spawned (PID ${dashProcess.pid}) but port ${port} not yet responding`)
        );
        console.log(chalk.dim("  It may still be compiling. Check with `arth status`."));
      }
    } catch (err) {
      dashSpinner.fail(chalk.red("Failed to start dashboard"));
      const message = err instanceof Error ? err.message : String(err);
      console.error(chalk.dim(`  ${message}`));
    }
  }

  // Write PID file
  await fs.writeFile(PID_FILE, JSON.stringify(pids, null, 2));

  console.log("");
  console.log(chalk.bold("Arth is running."));
  if (!opts.dashboardOnly) {
    console.log(chalk.dim(`  Engine:    http://localhost:${config.apiPort}`));
  }
  if (!opts.engineOnly) {
    console.log(chalk.dim(`  Dashboard: http://localhost:${config.dashboardPort}`));
  }
  console.log(chalk.dim(`  PID file:  ${PID_FILE}`));
  console.log("");
  console.log(chalk.dim("Run `arth stop` to shut down."));
}

export function registerStartCommand(program: Command): void {
  program
    .command("start")
    .description("Start the Arth engine and dashboard")
    .option("--engine-only", "Start only the engine without the dashboard")
    .option("--dashboard-only", "Start only the dashboard without the engine")
    .option("--force", "Kill existing processes and force a clean start")
    .action(async (options: { engineOnly?: boolean; dashboardOnly?: boolean; force?: boolean }) => {
      await startServices(options);
    });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for a TCP port to become available. Returns true if port is ready, false on timeout.
 */
function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;

    function attempt() {
      if (Date.now() > deadline) {
        resolve(false);
        return;
      }

      const sock = net.createConnection({ port, host: "127.0.0.1" });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        setTimeout(attempt, 500);
      });
    }

    attempt();
  });
}
