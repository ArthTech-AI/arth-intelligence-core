/**
 * Lightweight Codex session scanner for live dashboard.
 * Reads Codex JSONL files and returns data compatible with SessionSnapshot.
 */
import { readdir, readFile, lstat } from "node:fs/promises";
import { join, basename } from "node:path";
import { parseCodexRecords, summarizeCodex } from "./codex-events.js";

export interface CodexToolkitAction {
  type: "agent" | "skill" | "hook";
  name: string;
  detail?: string;
}

interface CodexLiveSnapshot {
  sessionId: string;
  cwd: string;
  model: string;
  startTime: string;
  costUsd: number | null;
  status: "active" | "idle" | "completed" | "failed" | "interrupted";
  toolCalls: number;
  filesModified: number;
  completed: boolean;
  prompt: string;
  result: string;
  latestActivity: string;
  workflow: CodexToolkitAction[];
}

/**
 * Recursively find Codex JSONL files modified after cutoff.
 */
export async function findCodexJsonlFiles(
  dir: string,
  cutoffMs: number,
): Promise<string[]> {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return results;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry);
    try {
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        const nested = await findCodexJsonlFiles(fullPath, cutoffMs);
        results.push(...nested);
      } else if (entry.endsWith(".jsonl") && info.mtimeMs > cutoffMs) {
        results.push(fullPath);
      }
    } catch {
      // Skip inaccessible
    }
  }

  return results;
}

/**
 * Parse a single Codex JSONL file into a lightweight snapshot.
 */
export async function parseCodexJsonl(
  filePath: string,
): Promise<CodexLiveSnapshot | null> {
  const content = await readFile(filePath, "utf-8");
  const summary = summarizeCodex(parseCodexRecords(content));
  if (!summary) return null;
  const lines = content.split("\n").filter((l) => l.trim());

  let sessionId = basename(filePath, ".jsonl");
  let cwd = "";
  let prompt = "";
  let toolCalls = 0;
  const filesModified = new Set<string>();
  const pendingPatches = new Map<string, string[]>();
  let latestActivity = "";
  let lastAssistantText = "";
  const workflow: CodexToolkitAction[] = [];

  for (const line of lines) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const type = event.type as string;
      const payload = event.payload as Record<string, unknown> | undefined;

      if (type === "session_meta" && payload) {
        if (payload.id) sessionId = String(payload.id);
        if (payload.cwd) cwd = String(payload.cwd);
      }

      // Codex stores user prompt and AGENTS.md as response_item with role "user"
      if (type === "response_item" && payload) {
        const role = payload.role as string | undefined;
        if (role === "user") {
          const itemContent = payload.content as Array<{ type: string; text?: string }> | undefined;
          if (Array.isArray(itemContent)) {
            for (const block of itemContent) {
              if (block.type === "input_text" && block.text) {
                // Grab actual user prompt (not system/agent instructions)
                if (!prompt && !block.text.startsWith("<") && !block.text.startsWith("#")) {
                  prompt = block.text.slice(0, 300);
                }
              }
            }
          }
        }
      }

      if (type === "response_item" && payload) {
        if (["function_call", "custom_tool_call"].includes(String(payload.type)) && payload.name) {
          toolCalls++;
          const args = String(payload.arguments ?? payload.input ?? "");
          const toolName = String(payload.name);
          latestActivity = toolName;

          if (toolName === "apply_patch" && typeof payload.call_id === "string") {
            pendingPatches.set(payload.call_id, [...args.matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\n]+)/g)].map((match) => match[1]));
          }
        }
        if (["function_call_output", "custom_tool_call_output"].includes(String(payload.type)) &&
            typeof payload.call_id === "string" && typeof payload.output === "string" &&
            payload.output.includes("Success. Updated the following files:")) {
          for (const path of pendingPatches.get(payload.call_id) ?? []) filesModified.add(path);
          pendingPatches.delete(payload.call_id);
        }
        // Capture assistant text for result
        if (payload.type === "message" && payload.role === "assistant") {
          const content = payload.content as Array<{ type: string; text?: string }> | undefined;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === "output_text" && block.text && block.text.length > 10) {
                lastAssistantText = block.text.slice(0, 500);
              }
            }
          }
        }
      }

    } catch {
      // Skip malformed lines
    }
  }

  if (!cwd) return null;

  return {
    sessionId,
    cwd,
    model: summary.model,
    startTime: summary.startTime,
    costUsd: summary.costUsd,
    status: summary.status,
    toolCalls,
    filesModified: filesModified.size,
    completed: summary.completed,
    prompt,
    result: lastAssistantText,
    latestActivity,
    workflow,
  };
}
