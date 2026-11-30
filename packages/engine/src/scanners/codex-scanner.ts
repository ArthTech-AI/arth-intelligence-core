/**
 * Codex live session scanner.
 * Wraps codex-live-scanner.ts with LiveScanner interface.
 */
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type { LiveScanner, ScanOptions } from "./types.js";
import type { SessionSnapshot } from "../parsers/claude-code-parser.js";
import { findCodexJsonlFiles, parseCodexJsonl } from "../parsers/codex-live-scanner.js";
import { registerScanner } from "./registry.js";

export class CodexScanner implements LiveScanner {
  readonly tool = "codex-cli";

  async hasData(_projectPath: string): Promise<boolean> {
    try {
      await stat(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions"));
      return true;
    } catch {
      return false;
    }
  }

  async scan(projectPath: string, options: ScanOptions): Promise<SessionSnapshot[]> {
    const codexSessionsDir = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
    const snapshots: SessionSnapshot[] = [];
    const activeCutoff = Date.now() - options.activeThresholdMs;

    let codexFiles: string[];
    try {
      codexFiles = await findCodexJsonlFiles(codexSessionsDir, options.cutoffMs);
    } catch {
      return [];
    }

    for (const cfPath of codexFiles) {
      try {
        const cfStat = await stat(cfPath);
        const parsed = await parseCodexJsonl(cfPath);
        if (!parsed || resolve(parsed.cwd) !== resolve(projectPath)) continue;

        if (options.skipSessionIds?.has(parsed.sessionId)) continue;
        if (snapshots.length >= options.maxFiles) break;

        const isCodexActive = cfStat.mtimeMs > activeCutoff;
        // Use file birth time as start if session_meta didn't have start_time
        const startMs = parsed.startTime ? Date.parse(parsed.startTime) : cfStat.birthtimeMs;
        const endMs = isCodexActive ? Date.now() : cfStat.mtimeMs;
        const elapsed = (endMs - startMs) / 1000;

        // Detect task type from first user prompt
        let taskType = "implementation";
        const lower = parsed.prompt.toLowerCase();
        if (lower.includes("test") || lower.includes("spec")) taskType = "testing";
        else if (lower.includes("review") || lower.includes("audit")) taskType = "code-review";
        else if (lower.includes("plan") || lower.includes("design")) taskType = "planning";
        else if (lower.includes("refactor")) taskType = "refactoring";

        snapshots.push({
          sessionId: parsed.sessionId,
          tool: "codex-cli",
          status: parsed.status === "completed" || parsed.status === "failed" ? parsed.status
            : parsed.status === "active" && isCodexActive ? "active" : "idle",
          startTime: new Date(startMs).toISOString(),
          elapsedSecs: Math.max(0, Math.round(elapsed)),
          costUsd: parsed.costUsd,
          taskType,
          summary: parsed.prompt.slice(0, 300) || "(no prompt captured)",
          toolCalls: parsed.toolCalls,
          filesModified: parsed.filesModified,
          model: parsed.model,
          workflow: parsed.workflow.map((w) => ({ type: w.type, name: w.name, detail: w.detail })),
          result: parsed.result,
          branch: "",
          subagents: [],
          latestActivity: isCodexActive ? parsed.latestActivity : "",
          phases: [],
          workflowId: parsed.sessionId,
          workflowName: "ad-hoc",
          merged: false,
        });
      } catch { /* skip individual codex file */ }
    }

    return snapshots;
  }
}

registerScanner(new CodexScanner());
