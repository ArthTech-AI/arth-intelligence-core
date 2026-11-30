import { spawn } from "node:child_process";
import type { ToolName } from "@arth/shared";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface DispatchResult {
  taskId: string;
  tool: ToolName;
  success: boolean;
  output: string;
  filesChanged: string[];
  costUsd: number;
  durationSecs: number;
}

export interface DispatchOptions {
  timeout?: number; // ms, default 600_000 (10 min)
  dryRun?: boolean;
  cwd?: string;
  env?: Record<string, string>;
}

interface ToolCommand {
  command: string;
  buildArgs: (prompt: string) => string[];
}

// ─── Tool Command Registry ───────────────────────────────────────────────────

const TOOL_COMMANDS: Record<string, ToolCommand> = {
  "claude-code": {
    command: "claude",
    buildArgs: (prompt) => [
      "-p",
      prompt,
      "--allowedTools",
      "Edit,Write,Bash,Read,Glob,Grep",
    ],
  },
  "codex-cli": {
    command: "codex",
    buildArgs: (prompt) => [prompt],
  },
  "gemini-cli": {
    command: "gemini",
    buildArgs: (prompt) => [prompt],
  },
};

const DISPATCHABLE_TOOLS: ToolName[] = [
  "claude-code",
  "codex-cli",
  "gemini-cli",
];

const DEFAULT_TIMEOUT_MS = 600_000; // 10 minutes

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function isDispatchable(tool: ToolName): boolean {
  return DISPATCHABLE_TOOLS.includes(tool);
}

export function getToolCommand(
  tool: ToolName,
): ToolCommand | null {
  return TOOL_COMMANDS[tool] ?? null;
}

/**
 * Extract file paths from CLI output by looking for common patterns
 * like "wrote", "edited", "created" followed by paths.
 */
function parseFilesChanged(output: string): string[] {
  const patterns = [
    /(?:wrote|edited|created|modified|updated|deleted)\s+[`"']?([^\s`"']+\.\w+)[`"']?/gi,
    /(?:Write|Edit|Create)\s+([^\s]+\.\w+)/g,
  ];

  const files = new Set<string>();
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(output)) !== null) {
      const filePath = match[1];
      if (filePath && !filePath.startsWith("http")) {
        files.add(filePath);
      }
    }
  }
  return [...files];
}

/**
 * Extract cost from CLI output by looking for dollar amounts.
 */
function parseCost(output: string): number {
  const match = output.match(/\$(\d+(?:\.\d+)?)/);
  return match ? parseFloat(match[1]) : 0;
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

function buildQueuedResult(taskId: string, tool: ToolName): DispatchResult {
  return {
    taskId,
    tool,
    success: true,
    output: `Task queued for ${tool} MCP pickup`,
    filesChanged: [],
    costUsd: 0,
    durationSecs: 0,
  };
}

function buildDryRunResult(
  taskId: string,
  tool: ToolName,
  prompt: string,
  projectPath: string,
): DispatchResult {
  const cmd = getToolCommand(tool);
  const cmdStr = cmd
    ? `${cmd.command} ${cmd.buildArgs(prompt).join(" ")}`
    : `[queued for ${tool}]`;

  return {
    taskId,
    tool,
    success: true,
    output: `[dry-run] Would execute in ${projectPath}: ${cmdStr}`,
    filesChanged: [],
    costUsd: 0,
    durationSecs: 0,
  };
}

export async function dispatchTask(
  taskId: string,
  tool: ToolName,
  prompt: string,
  projectPath: string,
  options?: DispatchOptions,
): Promise<DispatchResult> {
  // Dry-run: return immediately with mock result
  if (options?.dryRun) {
    return buildDryRunResult(taskId, tool, prompt, projectPath);
  }

  // Non-dispatchable tools (cursor, kiro) are queued for MCP pickup
  if (!isDispatchable(tool)) {
    return buildQueuedResult(taskId, tool);
  }

  const cmd = getToolCommand(tool);
  if (!cmd) {
    return {
      taskId,
      tool,
      success: false,
      output: `No command configuration found for tool: ${tool}`,
      filesChanged: [],
      costUsd: 0,
      durationSecs: 0,
    };
  }

  const timeoutMs = options?.timeout ?? DEFAULT_TIMEOUT_MS;
  const cwd = options?.cwd ?? projectPath;

  const startTime = Date.now();
  const controller = new AbortController();

  return new Promise<DispatchResult>((resolve) => {
    const child = spawn(cmd.command, cmd.buildArgs(prompt), {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...options?.env },
      signal: controller.signal,
    });

    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    child.stdout.on("data", (data: Buffer) => chunks.push(data));
    child.stderr.on("data", (data: Buffer) => errChunks.push(data));

    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      const durationSecs = (Date.now() - startTime) / 1000;
      const stdout = Buffer.concat(chunks).toString("utf-8");
      const stderr = Buffer.concat(errChunks).toString("utf-8");
      const combinedOutput = stdout + (stderr ? `\n[stderr]\n${stderr}` : "");

      resolve({
        taskId,
        tool,
        success: code === 0,
        output: combinedOutput,
        filesChanged: parseFilesChanged(combinedOutput),
        costUsd: parseCost(combinedOutput),
        durationSecs,
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      const durationSecs = (Date.now() - startTime) / 1000;
      resolve({
        taskId,
        tool,
        success: false,
        output: `Spawn error: ${err.message}`,
        filesChanged: [],
        costUsd: 0,
        durationSecs,
      });
    });
  });
}
