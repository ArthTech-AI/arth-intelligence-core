import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { createDb, closeDb, backfillAll, backfillSession } from "@arth/engine";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// ─── Shared backfill action ───────────────────────────────────────────────────

async function runBackfill(opts: { session?: string; limit?: string; dryRun?: boolean }): Promise<void> {
  const { db, client } = createDb(DATABASE_URL);
  const spinner = ora("Connecting to database...").start();

  try {
    const dryRun = Boolean(opts.dryRun);
    const sessionId = opts.session as string | undefined;
    const limit = opts.limit !== undefined ? Number(opts.limit) : undefined;

    if (dryRun) {
      spinner.info(chalk.yellow("Dry-run mode — no writes will occur"));
    }

    if (sessionId) {
      spinner.text = `Backfilling session ${sessionId}...`;
      const created = await backfillSession(db, sessionId, dryRun);
      spinner.succeed(
        chalk.green(
          `Session ${sessionId}: ${dryRun ? "~" : ""}${created} segment(s) ${dryRun ? "estimated" : "created"}`,
        ),
      );
    } else {
      spinner.text = "Loading session list...";

      const result = await backfillAll(db, { limit, dryRun });

      if (result.errors.length > 0) {
        for (const err of result.errors) {
          console.error(chalk.red(`  Error: ${err}`));
        }
      }

      if (result.errors.length > 0 && result.sessionsProcessed === 0) {
        spinner.fail(chalk.red(`Backfill failed — ${result.errors.length} error(s)`));
        process.exit(1);
      }

      spinner.succeed(
        chalk.green(
          `Backfill complete: ${result.sessionsProcessed} session(s) processed, ` +
            `${result.segmentsCreated} segment(s) ${dryRun ? "estimated" : "created"}` +
            (result.sessionsSkipped > 0
              ? chalk.yellow(`, ${result.sessionsSkipped} session(s) skipped due to errors`)
              : ""),
        ),
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    spinner.fail(chalk.red(`Backfill failed: ${msg}`));
    process.exit(1);
  } finally {
    await closeDb(client);
  }
}

// ─── Command Registration ─────────────────────────────────────────────────────

export function registerSegmentsCommand(program: Command): void {
  const segments = program
    .command("segments")
    .description("Manage session segments");

  // Nested subcommand: arth segments backfill
  segments
    .command("backfill")
    .description("Backfill session segments for historical sessions")
    .option("--session <id>", "Only backfill this specific session ID")
    .option("--limit <n>", "Maximum number of sessions to process")
    .option("--dry-run", "Show what would be done without writing to DB", false)
    .action(runBackfill);

  // Top-level colon-syntax alias: arth segments:backfill
  program
    .command("segments:backfill")
    .description("Backfill session segments for historical sessions")
    .option("--session <id>", "Only backfill this specific session ID")
    .option("--limit <n>", "Maximum number of sessions to process")
    .option("--dry-run", "Show what would be done without writing to DB", false)
    .action(runBackfill);
}
