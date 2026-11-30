import type { Command } from "commander";
import { join } from "path";
import { existsSync } from "fs";
import { readConfig, detectInstalledTools, resolveToolkits } from "../config.js";

export function registerStatusCommand(program: Command): void {
  program
    .command("status")
    .description("Show current clade configuration and sync status")
    .action(() => {
      const projectDir = process.cwd();
      const config = readConfig(projectDir);

      if (!config) {
        console.log("No .clade.json found. Run `clade init` to set up.");
        return;
      }

      const toolkits = resolveToolkits(config);

      console.log("\nclade status\n");

      if (toolkits.length === 1) {
        const tk = toolkits[0];
        const manifestExists = existsSync(join(tk.path, "portable.manifest"));
        console.log(`Toolkit: ${tk.path} ${manifestExists ? "(found)" : "(NOT FOUND)"}`);
      } else {
        console.log(`Toolkits (${toolkits.length}):`);
        for (const tk of toolkits) {
          const manifestExists = existsSync(join(tk.path, "portable.manifest"));
          const status = manifestExists ? "(found)" : "(NOT FOUND)";
          console.log(`  [${tk.precedence ?? "?"}] ${tk.name}: ${tk.path} ${status}`);
        }
      }
      console.log(`Config:  .clade.json (version ${config.version})`);

      console.log(`\nTargets: ${Object.keys(config.targets).join(", ") || "none"}`);

      console.log(`\nSelected:`);
      console.log(`  Agents: ${config.agents.length > 0 ? config.agents.join(", ") : "all"}`);
      console.log(`  Skills: ${config.skills.length > 0 ? config.skills.join(", ") : "all"}`);
      console.log(`  Hooks:  ${config.hooks.length > 0 ? config.hooks.join(", ") : "all"}`);

      // Detect installed tools
      console.log("\nInstalled tools:");
      const detected = detectInstalledTools();
      for (const tool of detected) {
        const selected = config.tools.includes(tool.name);
        const status = tool.installed ? "installed" : "not found";
        const mark = selected ? ">" : " ";
        console.log(`  ${mark} ${tool.name}: ${status}${tool.path ? ` (${tool.path})` : ""}`);
      }

      // Show generated file locations
      console.log("\nOutput locations:");
      for (const [toolName, targetCfg] of Object.entries(config.targets)) {
        const cfg = targetCfg as Record<string, string>;
        const locations = Object.values(cfg).join(", ");
        console.log(`  ${toolName}: ${locations}`);
      }

      console.log('\nRun `clade sync` to update generated files.');
      console.log('Run `clade sync --dry-run` to preview changes.');
    });
}
