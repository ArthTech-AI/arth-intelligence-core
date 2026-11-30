import type { Command } from "commander";
import { join } from "path";
import { existsSync } from "fs";
import { homedir } from "os";
import {
  readConfig,
  writeConfig,
  detectInstalledTools,
  defaultConfig,
  getTargetDefaults,
  type CladeConfig,
} from "../config.js";
import { resolveToolkitPath } from "../manifest.js";
import { runSync } from "./sync.js";
import { SKILL_BUNDLES } from "@arth/shared";

// ─── Init Wizard ──────────────────────────────────────────────────────────────

export async function runInit(projectDir: string): Promise<void> {
  // Lazy-load prompts to avoid startup cost
  const { checkbox, select, input, confirm } = await import("@inquirer/prompts");

  console.log("\nclade init — set up AI tool sync\n");

  // Check for existing config
  const existingConfig = readConfig(projectDir);
  if (existingConfig) {
    const overwrite = await confirm({
      message: ".clade.json already exists. Overwrite?",
      default: false,
    });
    if (!overwrite) {
      console.log("Aborted.");
      return;
    }
  }

  // Step 1: Detect installed tools
  const detected = detectInstalledTools();
  const installedTools = detected.filter((t) => t.installed);
  const toolChoices = detected.map((t) => ({
    name: `${t.name}${t.installed ? " (detected)" : " (not found)"}`,
    value: t.name,
    checked: t.installed,
  }));

  const selectedTools = await checkbox({
    message: "Which AI tools do you use?",
    choices: toolChoices,
  });

  if (selectedTools.length === 0) {
    console.log("No tools selected. Exiting.");
    return;
  }

  // Step 2: Detect toolkit path
  const defaultToolkitPath = resolveToolkitPath();
  const toolkitExists = existsSync(defaultToolkitPath);

  let toolkitPath: string;
  if (toolkitExists) {
    const useDefault = await confirm({
      message: `Found toolkit at ${defaultToolkitPath}. Use this?`,
      default: true,
    });
    if (useDefault) {
      toolkitPath = defaultToolkitPath;
    } else {
      toolkitPath = await input({
        message: "Enter toolkit path:",
        default: join(homedir(), ".claude-agents"),
      });
    }
  } else {
    toolkitPath = await input({
      message: "Toolkit not found at default location. Enter path:",
      default: join(homedir(), ".claude-agents"),
    });
  }

  // Step 3: Skill bundle selection
  const bundleChoices = SKILL_BUNDLES.map((bundle, idx) => ({
    name: `${bundle.name} — ${bundle.description}`,
    value: idx,
  }));

  bundleChoices.push({ name: "Custom selection", value: -1 });

  const bundleIdx = await select({
    message: "Select a skill bundle:",
    choices: bundleChoices,
  });

  let selectedAgents: string[] = [];
  let selectedSkills: string[] = [];
  let selectedHooks: string[] = [];

  if (bundleIdx === -1) {
    // Custom selection — show all available from manifest
    const manifestPath = join(toolkitPath, "portable.manifest");
    if (existsSync(manifestPath)) {
      const { parseManifest } = await import("../manifest.js");
      const manifest = parseManifest(manifestPath, toolkitPath);

      selectedAgents = await checkbox({
        message: "Select agents:",
        choices: manifest.agents.map((a) => ({
          name: `${a.name} — ${a.description.slice(0, 60)}`,
          value: a.name,
          checked: true,
        })),
      });

      selectedSkills = await checkbox({
        message: "Select skills:",
        choices: manifest.skills.map((s) => ({
          name: `${s.name} — ${s.description.slice(0, 60)}`,
          value: s.name,
          checked: true,
        })),
      });

      selectedHooks = await checkbox({
        message: "Select hooks:",
        choices: manifest.hooks.map((h) => ({
          name: h.name,
          value: h.filename,
          checked: true,
        })),
      });
    }
  } else {
    const bundle = SKILL_BUNDLES[bundleIdx];
    if (bundle) {
      selectedAgents = bundle.agents;
      selectedSkills = bundle.skills;
      selectedHooks = bundle.hooks;
    }
  }

  // Step 4: Build config
  const config: CladeConfig = {
    ...defaultConfig(),
    toolkitPath:
      toolkitPath !== join(homedir(), ".claude-agents")
        ? toolkitPath
        : undefined,
    tools: selectedTools,
    agents: selectedAgents,
    skills: selectedSkills,
    hooks: selectedHooks,
    targets: {},
  };

  // Set up targets for each selected tool
  for (const tool of selectedTools) {
    const defaults = getTargetDefaults(tool);
    if (Object.keys(defaults).length > 0) {
      (config.targets as Record<string, Record<string, string>>)[tool] =
        defaults;
    }
  }

  // Step 5: Write config
  writeConfig(projectDir, config);
  console.log("\nWrote .clade.json");

  // Step 6: Run sync
  const doSync = await confirm({
    message: "Run clade sync now?",
    default: true,
  });

  if (doSync) {
    await runSync(projectDir, { dryRun: false, mcp: false });
  }

  // Summary
  console.log("\nSetup complete!");
  console.log(`  Tools: ${selectedTools.join(", ")}`);
  console.log(`  Agents: ${selectedAgents.length}`);
  console.log(`  Skills: ${selectedSkills.length}`);
  console.log(`  Hooks: ${selectedHooks.length}`);
  console.log("\nRun `clade sync` any time to re-sync.");
}

export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description("Interactive setup — detect tools, select bundles, sync")
    .action(async () => {
      const projectDir = process.cwd();
      await runInit(projectDir);
    });
}
