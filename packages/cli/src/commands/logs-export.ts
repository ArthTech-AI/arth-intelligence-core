/**
 * arth logs export [--out file.zip]
 *
 * Calls POST /api/admin/export with bearer token from config (ARTH_ADMIN_TOKEN env),
 * streams response to disk.
 *
 * Default output filename: arth-diagnostics-<timestamp>.zip
 */

import { Command } from "commander";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

const DASHBOARD_URL =
  process.env.ARTH_DASHBOARD_URL ?? process.env.DASHBOARD_URL ?? "http://localhost:3001";

const ADMIN_TOKEN = process.env.ARTH_ADMIN_TOKEN ?? "";

export function registerLogsExportCommand(program: Command): void {
  // `logs` is a parent command; `export` is the sub-command.
  // We register as `logs export` by using a space-separated name in commander.
  const logsCmd = program.commands.find((c) => c.name() === "logs");

  if (logsCmd) {
    // logs parent already registered — add export sub-command
    logsCmd
      .command("export")
      .description("Download diagnostic bundle (docker logs + pg slice + settings) as a zip file")
      .option("--out <file>", "Output filename (default: arth-diagnostics-<timestamp>.zip)")
      .action(handleLogsExport);
  } else {
    // Create the logs parent command + export sub-command
    const newLogsCmd = program.command("logs").description("Log management commands");
    newLogsCmd
      .command("export")
      .description("Download diagnostic bundle (docker logs + pg slice + settings) as a zip file")
      .option("--out <file>", "Output filename (default: arth-diagnostics-<timestamp>.zip)")
      .action(handleLogsExport);
  }
}

async function handleLogsExport(opts: { out?: string }): Promise<void> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = opts.out ?? `arth-diagnostics-${timestamp}.zip`;

  process.stderr.write(`Requesting diagnostic bundle from ${DASHBOARD_URL}...\n`);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (ADMIN_TOKEN) {
    headers["Authorization"] = `Bearer ${ADMIN_TOKEN}`;
  }

  let res: Response;
  try {
    res = await fetch(`${DASHBOARD_URL}/api/admin/export`, {
      method: "POST",
      headers,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: Could not reach dashboard at ${DASHBOARD_URL}.\nDetail: ${detail}\n`);
    process.exit(1);
  }

  if (res.status === 401) {
    process.stderr.write(
      "Error: Unauthorized. Set ARTH_ADMIN_TOKEN to match the dashboard ARTH_ADMIN_TOKEN env var.\n",
    );
    process.exit(1);
  }

  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { error?: string; detail?: string };
      detail = body.detail ?? body.error ?? "";
    } catch {
      detail = await res.text().catch(() => "");
    }
    process.stderr.write(`Error: Export failed (HTTP ${res.status}): ${detail}\n`);
    process.exit(1);
  }

  if (!res.body) {
    process.stderr.write("Error: Empty response body.\n");
    process.exit(1);
  }

  // Stream response to disk
  const writer = createWriteStream(outFile);
  try {
    await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), writer);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: Failed to write ${outFile}: ${detail}\n`);
    process.exit(1);
  }

  // Derive filename from Content-Disposition if present
  const disposition = res.headers.get("content-disposition") ?? "";
  const filenameMatch = disposition.match(/filename="([^"]+)"/);
  const serverFilename = filenameMatch ? filenameMatch[1] : null;

  process.stdout.write(
    `Bundle saved to: ${outFile}${serverFilename && serverFilename !== outFile ? ` (server filename: ${serverFilename})` : ""}\n`,
  );
}
