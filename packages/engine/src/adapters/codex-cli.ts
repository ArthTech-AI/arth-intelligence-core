import { exec } from "node:child_process";
import { promisify } from "node:util";
import type {
  ToolAdapter,
  ToolInfo,
  Session,
  AgentEvent,
  Cost,
  ToolCapability,
} from "@arth/shared";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { findCodexJsonlFiles } from "../parsers/codex-live-scanner.js";
import { parseCodexRecords, summarizeCodex, object, tokens } from "../parsers/codex-events.js";

const execAsync = promisify(exec);

export class CodexCliAdapter implements ToolAdapter {
  readonly name = "codex-cli" as const;
  private readonly files = new Map<string, string>();
  constructor(private readonly codexDir = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {}

  async detect(): Promise<ToolInfo> {
    try {
      const { stdout } = await execAsync("which codex");
      const path = stdout.trim();

      let version: string | undefined;
      try {
        const { stdout: versionOut } = await execAsync("codex --version");
        version = versionOut.trim();
      } catch {
        // Version detection is optional
      }

      return {
        name: this.name,
        installed: true,
        version,
        path,
      };
    } catch {
      return {
        name: this.name,
        installed: false,
      };
    }
  }

  async findSessions(projectPath: string): Promise<Session[]> {
    const sessions: Session[] = [];
    for (const file of await findCodexJsonlFiles(join(this.codexDir, "sessions"), -Infinity)) {
      try {
        const summary = summarizeCodex(parseCodexRecords(await readFile(file, "utf8")));
        if (!summary || resolve(summary.cwd) !== resolve(projectPath)) continue;
        const info = await stat(file);
        this.files.set(summary.sessionId, file);
        sessions.push({ id: summary.sessionId, projectId: "", tool: this.name,
          status: summary.status === "failed" ? "errored" : summary.status === "interrupted" ? "idle"
            : summary.status === "active" && info.mtimeMs < Date.now() - 300_000 ? "idle" : summary.status,
          startedAt: summary.startTime ? new Date(summary.startTime) : info.birthtime,
          totalCost: null });
      } catch { /* Concurrent session removal is normal. */ }
    }
    return sessions;
  }

  /** Replay recorded evidence, then follow complete JSONL records until cancelled.
   * No process is started and inactivity is never a failure signal.
   */
  async *attach(session: Session, options: { signal?: AbortSignal; follow?: boolean; pollMs?: number } = {}): AsyncIterable<AgentEvent> {
    const file = this.files.get(session.id);
    if (!file) throw new Error("Discover this session before attaching");
    let consumed = 0, previousInput = 0, previousOutput = 0;
    let model = "unknown";
    const seen = new Set<string>();
    while (!options.signal?.aborted) {
      const content = await readFile(file, "utf8");
      if (content.length < consumed) throw new Error("Codex rollout was truncated; rediscover the session");
      const end = content.lastIndexOf("\n") + 1;
      const records = content.slice(consumed, end).split("\n");
      for (const line of records) {
        if (options.signal?.aborted) return;
        const offset = consumed;
        consumed += line.length + 1;
        if (!line) continue;
        const record = parseCodexRecords(line)[0];
        if (!record) continue;
        const p = record.payload;
        if ((record.type === "session_meta" || record.type === "turn_context") && typeof p.model === "string") model = p.model;
        let type: AgentEvent["type"] | undefined;
        let data: Record<string, unknown> = {};
        if (record.type === "response_item" && ["function_call", "custom_tool_call"].includes(String(p.type))) {
          const key = typeof p.call_id === "string" ? p.call_id : `${offset}`;
          if (seen.has(key)) continue;
          seen.add(key);
          type = "tool_used";
          data = { name: p.name, arguments: p.arguments ?? p.input, callId: p.call_id, evidence: "rollout" };
        }
        if (record.type === "event_msg") {
          if (["task_started", "task_complete", "task_failed", "turn_failed", "turn_aborted", "task_interrupted"].includes(String(p.type))) {
            type = "task_updated";
            data = { status: p.type === "task_started" ? "active" : p.type === "task_complete" ? (object(p.info).status === "failed" ? "failed" : "completed")
              : ["turn_aborted", "task_interrupted"].includes(String(p.type)) ? "interrupted" : "failed", evidence: "rollout" };
          }
          if (p.type === "token_count") {
            const usage = object(object(p.info).total_token_usage);
            const input = tokens(usage.input_tokens), output = tokens(usage.output_tokens);
            if (Object.keys(usage).length && (input !== previousInput || output !== previousOutput)) {
              // Decreasing counters begin a new epoch; do not emit negative usage.
              type = "cost_incurred";
              data = { model, inputTokens: input >= previousInput ? input - previousInput : input,
                outputTokens: output >= previousOutput ? output - previousOutput : output,
                cumulativeInputTokens: input, cumulativeOutputTokens: output, estimatedUSD: null, costKnown: false };
              previousInput = input; previousOutput = output;
            }
          }
        }
        if (type) yield { id: createHash("sha256").update(`${session.id}:${offset}:${line}`).digest("hex"),
          sessionId: session.id, type, data,
          timestamp: record.timestamp && Number.isFinite(Date.parse(record.timestamp)) ? new Date(record.timestamp) : session.startedAt };
      }
      consumed = end;
      if (!options.follow) return;
      try { await delay(Math.max(10, options.pollMs ?? 500), undefined, { signal: options.signal }); }
      catch (error) { if (options.signal?.aborted) return; throw error; }
    }
  }

  estimateCost(event: AgentEvent): Cost {
    return { model: "custom", inputTokens: tokens(event.data.inputTokens),
      outputTokens: tokens(event.data.outputTokens), estimatedUSD: null };
  }

  capabilities(): ToolCapability[] {
    return ["implementation", "sandbox-execution"];
  }
}
