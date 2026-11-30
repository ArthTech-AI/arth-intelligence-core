import { Command } from "commander";
import chalk from "chalk";
import {
  createDb,
  closeDb,
  listProjects,
  loadInsights,
  computeVelocityScore,
  getToolkitCoverageRate,
  sessions,
  sessionFacets,
} from "@arth/engine";
import { eq, desc, gte, and } from "drizzle-orm";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

const BOX_WIDTH = 79;

function line(content = ""): string {
  return content.padEnd(BOX_WIDTH);
}

function divider(): string {
  return chalk.dim("─".repeat(BOX_WIDTH));
}

function padRight(str: string, width: number): string {
  const visible = str.replace(/\x1b\[[0-9;]*m/g, "");
  const pad = Math.max(0, width - visible.length);
  return str + " ".repeat(pad);
}

function fmtCost(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function fmtDuration(secs: number): string {
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function registerSummaryCommand(program: Command): void {
  program
    .command("summary")
    .description("Show AI development session summary with velocity score and coaching insights")
    .option("--project <path>", "Project path override")
    .action(async (opts: { project?: string }) => {
      const start = Date.now();
      const { db, client } = createDb(DATABASE_URL);

      try {
        // Resolve project
        const allProjects = await listProjects(db);

        if (allProjects.length === 0) {
          console.log(divider());
          console.log(chalk.cyan("arth — Session Summary"));
          console.log(divider());
          console.log(chalk.dim("No sessions recorded yet"));
          console.log(divider());
          return;
        }

        let project = allProjects[0];
        if (opts.project) {
          const found = allProjects.find(
            (p) => p.path === opts.project || p.name === opts.project,
          );
          if (found) project = found;
        }

        // Date boundaries
        const now = new Date();
        const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
        const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

        // Gather data in parallel
        const [velocityResult, insights, sessionRows, coverageResult, facetRows] = await Promise.all([
          computeVelocityScore(db, project.id),
          loadInsights(db, project.id),
          db
            .select({
              id: sessions.id,
              totalCost: sessions.totalCost,
              startedAt: sessions.startedAt,
              endedAt: sessions.endedAt,
              tool: sessions.tool,
            })
            .from(sessions)
            .where(eq(sessions.projectId, project.id))
            .orderBy(desc(sessions.startedAt))
            .limit(30),
          getToolkitCoverageRate(db, project.id),
          db
            .select({ outcome: sessionFacets.outcome })
            .from(sessionFacets)
            .where(eq(sessionFacets.projectId, project.id)),
        ]);

        const elapsed = Date.now() - start;

        // State 1: Zero sessions
        const sessionCount = velocityResult.sessionCount;
        if (sessionCount === 0) {
          console.log(divider());
          console.log(chalk.cyan("arth — Session Summary"));
          console.log(divider());
          console.log(chalk.dim("No sessions recorded yet"));
          console.log(divider());
          return;
        }

        // ─── Last COMPLETED session ─────────────────────────────────────────
        const lastCompleted = sessionRows.find((s) => s.endedAt != null);

        let durationStr = "–";
        let lastCostStr = "–";
        let taskTypeStr = "–";
        let outcomeStr = "–";

        if (lastCompleted) {
          if (lastCompleted.endedAt && lastCompleted.startedAt) {
            const durationMs =
              new Date(lastCompleted.endedAt).getTime() -
              new Date(lastCompleted.startedAt).getTime();
            durationStr = fmtDuration(Math.round(durationMs / 1000));
          }
          if ((lastCompleted.totalCost ?? 0) > 0) {
            lastCostStr = fmtCost(lastCompleted.totalCost ?? 0);
          }
          taskTypeStr = lastCompleted.tool ?? "–";

          // Find facet for last completed session
          const abs = velocityResult.absoluteNumbers;
          if (abs.totalFacets > 0) {
            outcomeStr = abs.achievedCount > 0 ? "Achieved" : "Partial";
          }
        }

        // ─── Today stats ────────────────────────────────────────────────────
        const todaySessions = sessionRows.filter((s) => s.startedAt >= todayMidnight);
        const todayCount = todaySessions.length;
        const todayCost = todaySessions.reduce((sum, s) => sum + (s.totalCost ?? 0), 0);
        const todayDurationMs = todaySessions.reduce((sum, s) => {
          if (s.endedAt && s.startedAt) {
            return sum + (new Date(s.endedAt).getTime() - new Date(s.startedAt).getTime());
          }
          return sum;
        }, 0);

        // ─── This week stats ─────────────────────────────────────────────────
        const weekSessions = sessionRows.filter((s) => s.startedAt >= sevenDaysAgo);
        const weekCount = weekSessions.length;
        const weekCost = weekSessions.reduce((sum, s) => sum + (s.totalCost ?? 0), 0);

        // ─── Outcome absolute numbers ────────────────────────────────────────
        const abs = velocityResult.absoluteNumbers;
        const achievedCount = abs.achievedCount;
        const totalFacets = abs.totalFacets;

        // Compute avg cost from sessionRows
        const sessionsWithCost = sessionRows.filter((s) => (s.totalCost ?? 0) > 0);
        const avgCost = sessionsWithCost.length > 0
          ? sessionsWithCost.reduce((sum, s) => sum + (s.totalCost ?? 0), 0) / sessionsWithCost.length
          : 0;

        // ─── Render ──────────────────────────────────────────────────────────
        console.log(divider());
        console.log(chalk.cyan.bold("arth — Session Summary"));
        console.log(divider());

        // Last session row
        const lastSessionCols = [
          `Last session:  ${durationStr}`,
          lastCostStr,
          taskTypeStr,
          outcomeStr,
        ].join("  ");
        console.log(line(lastSessionCols));

        // Today row
        if (todayCount > 0) {
          const todayParts = [
            `Today:         ${todayCount} session${todayCount !== 1 ? "s" : ""}`,
            fmtCost(todayCost),
          ];
          if (todayDurationMs > 0) {
            todayParts.push(fmtDuration(Math.round(todayDurationMs / 1000)));
          }
          console.log(line(todayParts.join("  ")));
        }

        // This week row
        if (weekCount > 0) {
          const weekLine = `This week:     ${weekCount} session${weekCount !== 1 ? "s" : ""}  ${fmtCost(weekCost)}`;
          console.log(chalk.dim(line(weekLine)));
        }

        // ─── Velocity score section ──────────────────────────────────────────
        console.log(line(""));
        process.stdout.write(padRight("Velocity Score: ", 17));
        if (velocityResult.score === null) {
          console.log(chalk.dim(velocityResult.label));
        } else {
          process.stdout.write(chalk.cyan(String(velocityResult.score)));
          if (velocityResult.trendDelta !== null && velocityResult.trendDelta !== 0) {
            const delta = velocityResult.trendDelta > 0
              ? `+${velocityResult.trendDelta}`
              : String(velocityResult.trendDelta);
            const deltaStr = velocityResult.trendDelta > 0
              ? chalk.green(delta)
              : chalk.red(delta);
            process.stdout.write(`  (${deltaStr} this week)`);
          }
          console.log();
        }

        // Velocity breakdown (plain-English labels)
        if (velocityResult.score !== null) {
          console.log();

          // Sessions achieving their goal
          if (totalFacets > 0) {
            const goalLine = `Sessions achieving their goal:   ${achievedCount} of ${totalFacets} sessions`;
            console.log(chalk.dim(line(goalLine)));
          }

          // Toolkit breadth used
          if (coverageResult.available > 0 || coverageResult.used > 0) {
            const toolkitLine = `Toolkit breadth used:            ${coverageResult.used} of ${coverageResult.available} agents and skills`;
            console.log(chalk.dim(line(toolkitLine)));
          }

          // Cost per session vs average
          if (avgCost > 0) {
            const rolling = abs.rollingAvgCostUsd;
            const comparison = rolling > 0
              ? (Math.abs(avgCost - rolling) / rolling < 0.05
                ? `= ${fmtCost(rolling)} 30-day avg`
                : avgCost > rolling
                  ? `${fmtCost(Math.abs(avgCost - rolling))} above ${fmtCost(rolling)} 30-day avg`
                  : `${fmtCost(Math.abs(avgCost - rolling))} below ${fmtCost(rolling)} 30-day avg`)
              : "";
            const costLine = `Cost per session vs average:     ${fmtCost(avgCost)} avg${comparison ? `  (${comparison})` : ""}`;
            console.log(chalk.dim(line(costLine)));
          }
        }

        // ─── Coaching insights ────────────────────────────────────────────────
        const actionableInsights = insights.filter((i) => i.actionable).slice(0, 2);

        if (actionableInsights.length > 0) {
          console.log(line(""));
          console.log("Coaching:");
          for (const insight of actionableInsights) {
            const text = insight.description;
            const words = text.split(" ");
            const maxWidth = BOX_WIDTH - 10;
            let currentLine = "          ";

            for (const word of words) {
              if ((currentLine + word).replace(/\x1b\[[0-9;]*m/g, "").length > maxWidth) {
                console.log(chalk.dim(currentLine));
                currentLine = "          " + word + " ";
              } else {
                currentLine += word + " ";
              }
            }
            if (currentLine.trim().length > 0) {
              console.log(chalk.dim(currentLine));
            }
          }
        } else if (totalFacets === 0 && sessionCount < 10) {
          // Coaching tip when no facets data yet
          console.log(line(""));
          console.log(chalk.dim(line("[Action] Run arth record all — session outcomes not yet tracked")));
        }

        // Weakest component suggestion
        if (velocityResult.weakestComponent) {
          console.log(line(""));
          console.log(chalk.dim(line(`Tip: ${velocityResult.weakestComponent.suggestion}`)));
        }

        console.log(divider());

        if (elapsed > 2000) {
          process.stderr.write(chalk.yellow(`Warning: summary took ${elapsed}ms (>2000ms)\n`));
        }
      } finally {
        await closeDb(client);
      }
    });
}
