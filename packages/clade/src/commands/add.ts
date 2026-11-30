import type { Command } from "commander";
import { readConfig, writeConfig } from "../config.js";
import { runSync } from "./sync.js";

export function registerAddCommand(program: Command): void {
  program
    .command("add <type> <name>")
    .description("Add an agent, skill, or hook to .clade.json")
    .option("--no-sync", "Skip automatic sync after adding")
    .action(async (type: string, name: string, opts) => {
      const projectDir = process.cwd();
      const config = readConfig(projectDir);

      if (!config) {
        console.error("No .clade.json found. Run `clade init` first.");
        process.exit(1);
      }

      switch (type) {
        case "agent":
          if (!config.agents.includes(name)) {
            config.agents.push(name);
            console.log(`Added agent: ${name}`);
          } else {
            console.log(`Agent already included: ${name}`);
          }
          break;

        case "skill":
          if (!config.skills.includes(name)) {
            config.skills.push(name);
            console.log(`Added skill: ${name}`);
          } else {
            console.log(`Skill already included: ${name}`);
          }
          break;

        case "hook":
          if (!config.hooks.includes(name)) {
            config.hooks.push(name);
            console.log(`Added hook: ${name}`);
          } else {
            console.log(`Hook already included: ${name}`);
          }
          break;

        case "tool":
          if (!config.tools.includes(name)) {
            config.tools.push(name);
            console.log(`Added tool: ${name}`);
          } else {
            console.log(`Tool already included: ${name}`);
          }
          break;

        default:
          console.error(
            `Unknown type: ${type}. Use: agent, skill, hook, or tool`,
          );
          process.exit(1);
      }

      writeConfig(projectDir, config);

      if (opts["sync"] !== false) {
        await runSync(projectDir, { dryRun: false, mcp: false });
      }
    });
}
