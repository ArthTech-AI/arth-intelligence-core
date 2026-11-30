import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import path from "node:path";
import { createDb, closeDb, orchestrate, listProjects } from "@arth/engine";
import type { TaskPlan, TaskStep, OrchestratorOptions } from "@arth/engine";
import type { DispatchResult } from "@arth/engine";
import type { ToolName } from "@arth/shared";
import { DEFAULT_PROJECT_CONFIG } from "@arth/shared";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// ─── Plan Display ───────────────────────────────────────────────────────────

function displayPlan(plan: TaskPlan): void {
  console.log();
  console.log(chalk.cyan.bold("  EXECUTION PLAN"));
  console.log(chalk.cyan("  " + "═".repeat(50)));

  for (const step of plan.steps) {
    const qualityPct = Math.round(step.confidence * 100);
    console.log(
      chalk.white(`  ${step.order}. `) +
        chalk.cyan(`[${step.taskType}]`.padEnd(16)) +
        chalk.dim("→ ") +
        chalk.yellow(step.tool.padEnd(14)) +
        chalk.dim(`(${qualityPct}% confidence)`),
    );
  }

  console.log();
  console.log(
    chalk.dim("  Est. cost: ") +
      chalk.green(`$${plan.estimatedCost.min.toFixed(2)}-${plan.estimatedCost.max.toFixed(2)}`) +
      chalk.dim(" | Est. time: ") +
      chalk.white(formatDuration(plan.estimatedDuration.min) + "-" + formatDuration(plan.estimatedDuration.max)),
  );
}

function formatDuration(secs: number): string {
  if (secs < 60) return `${Math.round(secs)}s`;
  const mins = Math.floor(secs / 60);
  const remaining = Math.round(secs % 60);
  return remaining > 0 ? `${mins}m ${remaining}s` : `${mins}m`;
}

// ─── Find Project ───────────────────────────────────────────────────────────

async function resolveProjectId(
  db: ReturnType<typeof createDb>["db"],
  projectOpt?: string,
): Promise<{ id: string; name: string; projectPath: string } | null> {
  const projects = await listProjects(db);

  if (projectOpt) {
    // Match by name, id, or path
    const match = projects.find(
      (p) =>
        p.id === projectOpt ||
        p.name === projectOpt ||
        p.path === projectOpt ||
        p.path.includes(projectOpt),
    );
    if (match) return { id: match.id, name: match.name, projectPath: match.path };

    console.error(chalk.red(`  Project not found: ${projectOpt}`));
    console.error(chalk.dim("  Available projects:"));
    for (const p of projects) {
      console.error(chalk.dim(`    - ${p.name} (${p.path})`));
    }
    return null;
  }

  // Default to current directory
  const cwd = process.cwd();
  const cwdMatch = projects.find(
    (p) => p.path === cwd || cwd.startsWith(p.path),
  );

  if (cwdMatch) {
    return { id: cwdMatch.id, name: cwdMatch.name, projectPath: cwdMatch.path };
  }

  // Use first project if only one exists
  if (projects.length === 1) {
    return { id: projects[0].id, name: projects[0].name, projectPath: projects[0].path };
  }

  console.error(chalk.red("  Could not determine project. Use --project to specify."));
  return null;
}

// ─── Command Registration ───────────────────────────────────────────────────

export function registerRunCommand(program: Command): void {
  program
    .command("run")
    .description("Run a task across your AI tools with intelligent routing")
    .argument("<description>", "Task description in natural language")
    .option("--project <name>", "Project name, ID, or path")
    .option("--tool <name>", "Force a specific tool for all steps")
    .option("--dry-run", "Show execution plan without running", false)
    .option("--yes", "Skip confirmation prompt", false)
    .action(async (description: string, opts) => {
      const { db, client } = createDb(DATABASE_URL);

      try {
        console.log(chalk.cyan.bold("\n  Arth Run\n"));

        const project = await resolveProjectId(db, opts.project as string | undefined);
        if (!project) {
          process.exit(1);
        }

        console.log(
          chalk.dim("  Project: ") + chalk.white(project.name) + chalk.dim(` (${project.projectPath})`),
        );
        console.log(chalk.dim("  Task: ") + chalk.white(description));

        // Determine installed tools from project config or defaults
        const installedTools: ToolName[] = DEFAULT_PROJECT_CONFIG.tools;

        let currentSpinner: ReturnType<typeof ora> | null = null;
        const startTime = Date.now();

        const options: OrchestratorOptions = {
          dryRun: opts.dryRun as boolean,
          skipConfirmation: opts.yes as boolean,
          forceTool: opts.tool as ToolName | undefined,
          installedTools,
          failureHandling: DEFAULT_PROJECT_CONFIG.failureHandling,

          onPlanReady: async (plan: TaskPlan): Promise<boolean> => {
            displayPlan(plan);
            console.log();

            if (opts.yes) return true;

            // Simple yes/no prompt
            const readline = await import("node:readline");
            const rl = readline.createInterface({
              input: process.stdin,
              output: process.stdout,
            });

            return new Promise<boolean>((resolve) => {
              rl.question(chalk.cyan("  Proceed? [Y/n] "), (answer) => {
                rl.close();
                const a = answer.trim().toLowerCase();
                resolve(a === "" || a === "y" || a === "yes");
              });
            });
          },

          onStepStart: (step: TaskStep, index: number, total: number) => {
            currentSpinner = ora({
              text: `Step ${index + 1}/${total}: ${step.taskType} with ${step.tool}...`,
              prefixText: "  ",
            }).start();
          },

          onStepComplete: (step: TaskStep, result: DispatchResult) => {
            if (currentSpinner) {
              if (result.success) {
                currentSpinner.succeed(
                  `${step.taskType} complete` +
                    chalk.dim(` (${formatDuration(result.durationSecs)}, $${result.costUsd.toFixed(3)})`),
                );
              } else {
                currentSpinner.fail(
                  `${step.taskType} failed` +
                    chalk.dim(` (${formatDuration(result.durationSecs)})`),
                );
              }
              currentSpinner = null;
            }
          },

          onStepFailed: (step: TaskStep, _result: DispatchResult, action) => {
            if (currentSpinner) {
              currentSpinner.fail(
                `${step.taskType} failed — ${action.action}: ${action.reason.slice(0, 80)}`,
              );
              currentSpinner = null;
            }
          },
        };

        const result = await orchestrate(db, project.id, project.projectPath, description, options);

        // Summary
        const elapsed = (Date.now() - startTime) / 1000;
        console.log();

        if (opts.dryRun) {
          displayPlan(result.plan);
          console.log(chalk.dim("\n  [dry-run] No tasks were executed.\n"));
          return;
        }

        console.log(chalk.cyan("  " + "═".repeat(50)));

        if (result.success) {
          console.log(chalk.green.bold("  ✓ All steps complete!"));
        } else {
          console.log(chalk.red.bold("  ✗ Task failed"));
          if (result.abortReason) {
            console.log(chalk.red(`  Reason: ${result.abortReason}`));
          }
        }

        const filesChanged = result.steps.reduce(
          (sum, s) => sum + s.dispatch.filesChanged.length,
          0,
        );

        console.log(
          chalk.dim("  Cost: ") +
            chalk.green(`$${result.totalCostUsd.toFixed(3)}`) +
            chalk.dim(" | Time: ") +
            chalk.white(formatDuration(elapsed)) +
            chalk.dim(" | Files: ") +
            chalk.white(`${filesChanged}`) +
            chalk.dim(" | Steps: ") +
            chalk.white(`${result.steps.length}`),
        );
        console.log();
      } finally {
        await closeDb(client);
      }
    });
}
