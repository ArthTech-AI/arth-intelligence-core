import { execSync } from "node:child_process";
import chalk from "chalk";
import { select } from "@inquirer/prompts";
import { runPrompts } from "./prompts.js";
import { scaffold } from "./scaffold.js";

// ---------------------------------------------------------------------------
// ASCII banner
// ---------------------------------------------------------------------------

const BANNER = `
${chalk.cyan("┌─────────────────────────────────────────────────┐")}
${chalk.cyan("│")}                                                 ${chalk.cyan("│")}
${chalk.cyan("│")}   ${chalk.bold.magenta("█▀▀█")} ${chalk.bold.magenta("█▀▀█")} ${chalk.bold.magenta("▀▀█▀▀")} ${chalk.bold.magenta("█  █")}                      ${chalk.cyan("│")}
${chalk.cyan("│")}   ${chalk.bold.magenta("█▄▄█")} ${chalk.bold.magenta("█▄▄▀")}   ${chalk.bold.magenta("█")}   ${chalk.bold.magenta("█▀▀█")}                      ${chalk.cyan("│")}
${chalk.cyan("│")}   ${chalk.bold.magenta("█  █")} ${chalk.bold.magenta("█  █")}   ${chalk.bold.magenta("█")}   ${chalk.bold.magenta("█  █")}                      ${chalk.cyan("│")}
${chalk.cyan("│")}                                                 ${chalk.cyan("│")}
${chalk.cyan("│")}   ${chalk.dim("AI Development Orchestrator")}                    ${chalk.cyan("│")}
${chalk.cyan("│")}                                                 ${chalk.cyan("│")}
${chalk.cyan("└─────────────────────────────────────────────────┘")}
`;

// ---------------------------------------------------------------------------
// Prerequisite checks
// ---------------------------------------------------------------------------

function getNodeMajor(): number {
  const match = process.version.match(/^v(\d+)/);
  return match ? parseInt(match[1], 10) : 0;
}

function isGitInstalled(): boolean {
  try {
    execSync("git --version", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function checkPrerequisites(): boolean {
  let ok = true;

  // Node 22+
  const nodeMajor = getNodeMajor();
  if (nodeMajor < 22) {
    console.log(
      chalk.red(`  ✖ Node.js 22+ required (found v${process.version})`),
    );
    ok = false;
  } else {
    console.log(
      chalk.green(`  ✔ Node.js ${process.version}`),
    );
  }

  // Git
  if (!isGitInstalled()) {
    console.log(chalk.red("  ✖ git is not installed"));
    ok = false;
  } else {
    console.log(chalk.green("  ✔ git"));
  }

  console.log();
  return ok;
}

// ---------------------------------------------------------------------------
// Next steps
// ---------------------------------------------------------------------------

function printNextSteps(configPath: string): void {
  console.log();
  console.log(chalk.bold("  What's next:"));
  console.log();
  console.log(
    `  ${chalk.cyan("1.")} ${chalk.dim("cd into your project directory")}`,
  );
  console.log(
    `  ${chalk.cyan("2.")} Run ${chalk.bold.cyan("arth start")} to launch the engine & dashboard`,
  );
  console.log(
    `  ${chalk.cyan("3.")} Open the dashboard at ${chalk.underline.cyan("http://localhost:4800")}`,
  );
  console.log();
  console.log(
    chalk.dim(`  Config saved to ${configPath}`),
  );
  console.log();
  console.log(
    chalk.dim("  Docs: https://github.com/ArthTech-AI/arth-intelligence-core"),
  );
  console.log();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(BANNER);

  // Check prerequisites
  console.log(chalk.bold("  Checking prerequisites...\n"));
  const prereqOk = checkPrerequisites();

  if (!prereqOk) {
    console.log(
      chalk.red(
        "  Please install the missing prerequisites and try again.\n",
      ),
    );
    process.exit(1);
  }

  // Choose setup path
  const setupPath = await select({
    message: "How would you like to set up Arth?",
    choices: [
      {
        name: "Quick Start (recommended)",
        value: "quick" as const,
        description: "Sensible defaults — Claude Code, Full Stack bundle, Guided mode",
      },
      {
        name: "Custom Setup",
        value: "custom" as const,
        description: "Full control over tools, skills, agents, and hooks",
      },
    ],
  });

  const isQuick = setupPath === "quick";

  // Run prompts
  console.log();
  const config = await runPrompts(isQuick);

  // Scaffold
  console.log();
  const { configPath } = await scaffold(config);

  // Done
  console.log();
  console.log(
    chalk.bold.green("  ✔ Arth is ready!"),
  );

  printNextSteps(configPath);
}

main().catch((err: Error) => {
  // Handle user interrupt (Ctrl+C) gracefully
  if (err.message?.includes("User force closed")) {
    console.log(chalk.dim("\n  Setup cancelled.\n"));
    process.exit(0);
  }
  console.error(chalk.red(`\n  Error: ${err.message}\n`));
  process.exit(1);
});
