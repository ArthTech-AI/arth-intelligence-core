import type { Command } from "commander";
import { existsSync } from "fs";
import { resolve } from "path";
import { readConfig, writeConfig, type ToolkitEntry } from "../config.js";

export function registerToolkitCommand(program: Command): void {
  const toolkit = program
    .command("toolkit")
    .description("Manage toolkit sources");

  // ─── clade toolkit add <path> ─────────────────────────────────────────────

  toolkit
    .command("add <pathOrUrl>")
    .description("Register a new toolkit source")
    .option("--name <name>", "Name for this toolkit")
    .option("--precedence <n>", "Precedence (lower = higher priority)", parseInt)
    .action((pathOrUrl: string, opts) => {
      const projectDir = process.cwd();
      const config = readConfig(projectDir);

      if (!config) {
        console.error("No .clade.json found. Run `clade init` first.");
        process.exit(1);
      }

      const resolvedPath = resolve(pathOrUrl);

      if (!existsSync(resolvedPath)) {
        console.error(`Path not found: ${resolvedPath}`);
        process.exit(1);
      }

      // Initialize toolkits array if needed
      if (!config.toolkits) {
        config.toolkits = [];

        // Migrate existing toolkitPath if present
        if (config.toolkitPath) {
          config.toolkits.push({
            name: "default",
            path: config.toolkitPath,
            precedence: 0,
          });
        }
      }

      const name = (opts["name"] as string) || deriveToolkitName(resolvedPath);
      const precedence = (opts["precedence"] as number | undefined) ??
        Math.max(0, ...config.toolkits.map((t) => t.precedence ?? 0)) + 10;

      // Check for duplicate name
      if (config.toolkits.some((t) => t.name === name)) {
        console.error(`Toolkit with name "${name}" already registered. Use a different --name.`);
        process.exit(1);
      }

      const entry: ToolkitEntry = { name, path: resolvedPath, precedence };
      config.toolkits.push(entry);

      writeConfig(projectDir, config);
      console.log(`Added toolkit: ${name} (${resolvedPath}, precedence: ${precedence})`);
    });

  // ─── clade toolkit list ───────────────────────────────────────────────────

  toolkit
    .command("list")
    .description("Show registered toolkits")
    .action(() => {
      const projectDir = process.cwd();
      const config = readConfig(projectDir);

      if (!config) {
        console.error("No .clade.json found. Run `clade init` first.");
        process.exit(1);
      }

      const toolkits = getEffectiveToolkits(config);

      if (toolkits.length === 0) {
        console.log("No toolkits configured.");
        return;
      }

      console.log("\nRegistered toolkits:\n");

      // Sort by precedence for display
      const sorted = [...toolkits].sort(
        (a, b) => (a.precedence ?? 100) - (b.precedence ?? 100),
      );

      for (const tk of sorted) {
        const exists = existsSync(tk.path);
        const manifestExists = existsSync(`${tk.path}/portable.manifest`);
        const status = !exists
          ? "(NOT FOUND)"
          : manifestExists
            ? "(ok)"
            : "(no manifest)";
        console.log(
          `  [${tk.precedence ?? "?"}] ${tk.name}: ${tk.path} ${status}`,
        );
      }
      console.log("");
    });

  // ─── clade toolkit remove <name> ──────────────────────────────────────────

  toolkit
    .command("remove <name>")
    .description("Unregister a toolkit source")
    .action((name: string) => {
      const projectDir = process.cwd();
      const config = readConfig(projectDir);

      if (!config) {
        console.error("No .clade.json found. Run `clade init` first.");
        process.exit(1);
      }

      if (!config.toolkits || config.toolkits.length === 0) {
        console.error("No toolkits registered.");
        process.exit(1);
      }

      const before = config.toolkits.length;
      config.toolkits = config.toolkits.filter((t) => t.name !== name);

      if (config.toolkits.length === before) {
        console.error(`Toolkit "${name}" not found.`);
        process.exit(1);
      }

      writeConfig(projectDir, config);
      console.log(`Removed toolkit: ${name}`);
    });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function deriveToolkitName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? "toolkit";
  // Strip leading dots
  return last.replace(/^\.+/, "") || "toolkit";
}

function getEffectiveToolkits(config: {
  toolkitPath?: string;
  toolkits?: ToolkitEntry[];
}): ToolkitEntry[] {
  if (config.toolkits && config.toolkits.length > 0) {
    return config.toolkits;
  }

  if (config.toolkitPath) {
    return [{ name: "default", path: config.toolkitPath, precedence: 0 }];
  }

  return [];
}
