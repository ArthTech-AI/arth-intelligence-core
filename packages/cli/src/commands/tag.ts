/**
 * arth tag <label> [--task X] [--observer-only]
 *
 * Prints (and attempts to copy to clipboard) the OTEL_RESOURCE_ATTRIBUTES
 * export line for experiment labelling.
 *
 * SC-2: stdout matches ^export OTEL_RESOURCE_ATTRIBUTES=arth\.experiment=[a-zA-Z0-9_-]+
 * EC-1: label sanitized (spaces → -, non-alphanum/dash/underscore stripped)
 * EC-9: clipboard failure is silent (note printed, no crash)
 */

import { Command } from "commander";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

/** EC-1: sanitize label — spaces → dash, strip non-alphanumeric/dash/underscore. */
function sanitizeLabel(raw: string): { sanitized: string; changed: boolean } {
  const withDashes = raw.replace(/\s+/g, "-");
  const sanitized = withDashes.replace(/[^a-zA-Z0-9_-]/g, "");
  return { sanitized, changed: sanitized !== raw };
}

/**
 * EC-9: attempt clipboard copy using pbcopy / xclip / wl-copy.
 * Returns true on success, false if no clipboard tool available.
 */
async function tryClipboard(text: string): Promise<boolean> {
  const tools: Array<{ cmd: string; args: string[] }> = [
    { cmd: "pbcopy", args: [] },          // macOS
    { cmd: "xclip", args: ["-selection", "clipboard"] }, // Linux X11
    { cmd: "wl-copy", args: [] },         // Linux Wayland
    { cmd: "clip", args: [] },            // Windows (Git Bash / WSL)
  ];

  for (const { cmd, args } of tools) {
    try {
      await execAsync(`which ${cmd}`, { timeout: 2_000 });
      // Tool exists — pipe text to it
      await new Promise<void>((resolve, reject) => {
        const child = exec(`${cmd} ${args.join(" ")}`, { timeout: 3_000 }, (err) => {
          if (err) reject(err);
          else resolve();
        });
        child.stdin?.write(text);
        child.stdin?.end();
      });
      return true;
    } catch {
      // Try next tool
    }
  }
  return false;
}

export function registerTagCommand(program: Command): void {
  program
    .command("tag <label>")
    .description(
      "Print export line for OTEL experiment labelling. " +
        "Paste into terminal before starting a Claude Code session.",
    )
    .option("--task <task>", "Append arth.task=<task> to the attributes string")
    .option(
      "--observer-only",
      "Add OTEL_OBSERVE_ONLY=true on a second export line (observer mode)",
    )
    .action(async (rawLabel: string, opts: { task?: string; observerOnly?: boolean }) => {
      // EC-1: sanitize label
      const { sanitized, changed } = sanitizeLabel(rawLabel);
      if (changed) {
        process.stderr.write(
          `Warning: Label sanitized to: ${sanitized}\n`,
        );
      }

      if (!sanitized) {
        process.stderr.write("Error: label is empty after sanitization.\n");
        process.exit(1);
      }

      // Build OTEL_RESOURCE_ATTRIBUTES value
      const attrParts = [`arth.experiment=${sanitized}`];
      if (opts.task) {
        // Sanitize task value the same way
        const { sanitized: taskSanitized } = sanitizeLabel(opts.task);
        if (taskSanitized) {
          attrParts.push(`arth.task=${taskSanitized}`);
        }
      }

      const exportLine = `export OTEL_RESOURCE_ATTRIBUTES=${attrParts.join(",")}`;

      // SC-2: print to stdout
      process.stdout.write(exportLine + "\n");

      // --observer-only: second export line
      if (opts.observerOnly) {
        process.stdout.write("export OTEL_OBSERVE_ONLY=true\n");
      }

      // EC-9: attempt clipboard copy silently
      try {
        const copied = await tryClipboard(exportLine);
        if (copied) {
          process.stdout.write("(copied to clipboard)\n");
        } else {
          process.stdout.write("(clipboard unavailable in this environment)\n");
        }
      } catch {
        // EC-9: never crash on clipboard failure
        process.stdout.write("(clipboard unavailable in this environment)\n");
      }
    });
}
