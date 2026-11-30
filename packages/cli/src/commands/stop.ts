import { Command } from "commander";
import chalk from "chalk";
import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const ARTH_DIR = path.join(os.homedir(), ".arth");
const PID_FILE = path.join(ARTH_DIR, "arth.pid");

interface PidRecord {
  enginePid?: number;
  dashboardPid?: number;
  startedAt: string;
}

export function registerStopCommand(program: Command): void {
  program
    .command("stop")
    .description("Stop the Arth engine and dashboard")
    .action(async () => {
      let pids: PidRecord;

      try {
        const raw = await fs.readFile(PID_FILE, "utf-8");
        pids = JSON.parse(raw) as PidRecord;
      } catch {
        console.log(chalk.yellow("Arth is not running (no PID file found)."));
        // Still clean up orphans
        await killOrphanedNextDev();
        return;
      }

      let stopped = 0;

      // Stop engine process
      if (pids.enginePid) {
        if (killProcess(pids.enginePid)) {
          console.log(chalk.green(`Stopped engine (PID ${pids.enginePid})`));
          stopped++;
        } else {
          console.log(
            chalk.dim(`Engine (PID ${pids.enginePid}) was not running`)
          );
        }
      }

      // Stop dashboard process
      if (pids.dashboardPid) {
        if (killProcess(pids.dashboardPid)) {
          console.log(
            chalk.green(`Stopped dashboard (PID ${pids.dashboardPid})`)
          );
          stopped++;
        } else {
          console.log(
            chalk.dim(`Dashboard (PID ${pids.dashboardPid}) was not running`)
          );
        }

        // Kill orphaned next dev children (child processes may survive parent SIGTERM)
        await killOrphanedNextDev();

        // Wipe .next cache to prevent corruption on next start
        await wipeDotNext();
      }

      // Clean up PID file
      try {
        await fs.unlink(PID_FILE);
      } catch {
        // Ignore if already gone
      }

      if (stopped > 0) {
        console.log(chalk.green("\nArth stopped successfully."));
      } else {
        console.log(chalk.yellow("\nNo running processes found. Cleaned up PID file."));
      }
    });
}

function killProcess(pid: number): boolean {
  try {
    // Check if process exists
    process.kill(pid, 0);
    // Send SIGTERM for graceful shutdown
    process.kill(pid, "SIGTERM");

    // Give it a moment, then force kill if needed
    setTimeout(() => {
      try {
        process.kill(pid, 0); // Check if still alive
        process.kill(pid, "SIGKILL"); // Force kill
      } catch {
        // Already dead — good
      }
    }, 3000);

    return true;
  } catch {
    return false;
  }
}

/**
 * Kill orphaned `next dev` processes that may have survived parent kill.
 * Dashboard spawns `npx next dev` which may leave child node processes.
 */
async function killOrphanedNextDev(): Promise<void> {
  try {
    const result = execSync(
      'pgrep -f "next dev" 2>/dev/null || true',
      { encoding: "utf-8", timeout: 5000 },
    ).trim();
    if (result) {
      let killed = 0;
      for (const pidStr of result.split("\n")) {
        const pid = parseInt(pidStr, 10);
        if (!isNaN(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGTERM");
            killed++;
          } catch { /* already dead */ }
        }
      }
      if (killed > 0) {
        console.log(chalk.dim(`  Cleaned up ${killed} orphaned next dev process(es)`));
      }
    }
  } catch { /* ignore */ }
}

/**
 * Remove .next build cache to prevent corrupted cache on next start.
 * This is needed because SIGTERM during compilation leaves partial files.
 */
async function wipeDotNext(): Promise<void> {
  try {
    const dashboardDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../../dashboard",
    );
    const dotNext = path.join(dashboardDir, ".next");
    await fs.rm(dotNext, { recursive: true, force: true });
    console.log(chalk.dim("  Cleared .next build cache"));
  } catch { /* ignore */ }
}
