import { Command } from "commander";
import chalk from "chalk";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { startServices } from "./start.js";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const PID_FILE = path.join(ARTH_DIR, "arth.pid");

interface PidRecord {
  enginePid?: number;
  dashboardPid?: number;
  startedAt: string;
}

/**
 * Stop all running Arth services. Returns true if anything was stopped.
 */
async function stopAll(options?: { engineOnly?: boolean; dashboardOnly?: boolean }): Promise<boolean> {
  const opts = options ?? {};
  let pids: PidRecord;

  try {
    const raw = await fs.readFile(PID_FILE, "utf-8");
    pids = JSON.parse(raw) as PidRecord;
  } catch {
    return false;
  }

  let stopped = 0;

  if (!opts.dashboardOnly && pids.enginePid) {
    if (killProcess(pids.enginePid)) {
      console.log(chalk.dim(`  Stopped engine (PID ${pids.enginePid})`));
      stopped++;
    }
  }

  if (!opts.engineOnly && pids.dashboardPid) {
    if (killProcess(pids.dashboardPid)) {
      console.log(chalk.dim(`  Stopped dashboard (PID ${pids.dashboardPid})`));
      stopped++;

      // Kill orphaned next dev children and wipe .next cache
      await killOrphanedNextDev();
      await wipeDotNext();
    }
  }

  // Clean up PID file if we stopped everything (or if both are now dead)
  if (!opts.engineOnly && !opts.dashboardOnly) {
    try {
      await fs.unlink(PID_FILE);
    } catch { /* ignore */ }
  }

  return stopped > 0;
}

function killProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
    process.kill(pid, "SIGTERM");
    // Give 2s then force kill
    setTimeout(() => {
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch { /* already dead */ }
    }, 2000);
    return true;
  } catch {
    return false;
  }
}

async function killOrphanedNextDev(): Promise<void> {
  try {
    const { execSync } = await import("node:child_process");
    // Find any next dev processes for the dashboard directory
    const dashboardDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../../dashboard",
    );
    const result = execSync(
      `pgrep -f "next dev.*${path.basename(dashboardDir)}" 2>/dev/null || true`,
      { encoding: "utf-8", timeout: 5000 },
    ).trim();
    if (result) {
      for (const pidStr of result.split("\n")) {
        const pid = parseInt(pidStr, 10);
        if (!isNaN(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGTERM");
          } catch { /* already dead */ }
        }
      }
    }
  } catch { /* ignore */ }
}

async function wipeDotNext(): Promise<void> {
  try {
    const dashboardDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../../dashboard",
    );
    const dotNext = path.join(dashboardDir, ".next");
    await fs.rm(dotNext, { recursive: true, force: true });
  } catch { /* ignore */ }
}

export function registerRestartCommand(program: Command): void {
  program
    .command("restart")
    .description("Restart the Arth engine and dashboard (stop + start)")
    .option("--engine-only", "Restart only the engine")
    .option("--dashboard-only", "Restart only the dashboard")
    .action(async (options: { engineOnly?: boolean; dashboardOnly?: boolean }) => {
      console.log(chalk.cyan("\nRestarting Arth...\n"));

      const didStop = await stopAll(options);
      if (didStop) {
        // Brief pause for ports to be released
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }

      await startServices(options);
    });
}
