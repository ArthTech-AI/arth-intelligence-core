/**
 * Phase stats accumulation + report extraction (pure logic).
 *
 * Extracted verbatim from runner.ts (tech-debt-god-objects.md US-3 — the stateless
 * "stat extraction" concern). These are pure functions over a PhaseStats accumulator:
 * no RunRunner state, no I/O. Kept behavior-identical; runner.ts re-exports
 * `summarizeToolInput` so existing importers are unaffected.
 */

import path from "node:path";

// ─── #91: Phase stats accumulator ────────────────────────────────────────────

export interface PhaseStats {
  filesWritten: Set<string>;
  filesReadCount: number;
  bashCount: number;
  agentsSpawned: { subagentType: string; description: string }[];
  lastBashResults: string[]; // capture last few Bash results for test/branch extraction
  assistantTexts: string[]; // capture assistant text for plan summary / PR URL extraction
}

export function makePhaseStats(): PhaseStats {
  return {
    filesWritten: new Set(),
    filesReadCount: 0,
    bashCount: 0,
    agentsSpawned: [],
    lastBashResults: [],
    assistantTexts: [],
  };
}

export function summarizeToolInput(toolName: string, input: Record<string, unknown>): string {
  try {
    switch (toolName) {
      case "Read":
      case "Write":
      case "Edit":
      case "NotebookEdit": {
        const fp = (input["file_path"] as string | undefined) ?? "";
        const base = fp ? path.basename(fp) : "(unknown)";
        const line = (input["start_line"] ?? input["old_string_line"]) as number | undefined;
        return line != null ? `${base}:${line}` : base;
      }
      case "Bash": {
        const cmd = ((input["command"] as string | undefined) ?? "").replace(/\n/g, " ");
        return cmd.slice(0, 80);
      }
      case "Glob": {
        return (input["pattern"] as string | undefined) ?? "(glob)";
      }
      case "Grep": {
        const pattern = (input["pattern"] as string | undefined) ?? "*";
        const searchPath = (input["path"] as string | undefined) ?? "*";
        return `${pattern} in ${searchPath}`;
      }
      case "Task": {
        const subType = (input["subagent_type"] as string | undefined) ?? "general-purpose";
        const desc = ((input["description"] as string | undefined) ?? "").slice(0, 60);
        return `${subType}: ${desc}`;
      }
      case "WebFetch": {
        const url = (input["url"] as string | undefined) ?? "(url)";
        return url.slice(0, 80);
      }
      case "WebSearch": {
        const query = (input["query"] as string | undefined) ?? "(query)";
        return query.slice(0, 80);
      }
      case "AskUserQuestion": {
        const questions = input["questions"] as Array<{ header?: string }> | undefined;
        return questions?.[0]?.header?.slice(0, 80) ?? "(question)";
      }
      default: {
        const keys = Object.keys(input);
        return keys.length > 0 ? `{${keys.slice(0, 5).join(", ")}}` : "(no input)";
      }
    }
  } catch {
    return toolName;
  }
}

// ─── #91: Phase report extractors (best-effort) ───────────────────────────────

const PR_URL_REGEX = /https:\/\/github\.com\/[^\s"')]+\/pull\/\d+/;

export function extractPrUrl(stats: PhaseStats): string | null {
  // Search assistant texts first (more reliable)
  for (const t of stats.assistantTexts) {
    const m = t.match(PR_URL_REGEX);
    if (m) return m[0];
  }
  // Fallback: search last Bash results
  for (const r of stats.lastBashResults) {
    const m = r.match(PR_URL_REGEX);
    if (m) return m[0];
  }
  return null;
}

export function extractPlanSummary(stats: PhaseStats): string | null {
  // Look for the first markdown H2 in assistant texts
  for (const t of stats.assistantTexts) {
    const m = t.match(/^##\s+(.+)/m);
    if (m) return m[1].trim().slice(0, 120);
  }
  return null;
}

export function extractTestCount(stats: PhaseStats): number | null {
  // e.g. "5 passed", "23 passed", "Tests: 23 passed"
  for (const r of stats.lastBashResults) {
    const m = r.match(/(\d+)\s+passed/i) ?? r.match(/Tests?:\s*(\d+)/i);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

export function extractTestFailures(stats: PhaseStats): number | null {
  for (const r of stats.lastBashResults) {
    const m = r.match(/(\d+)\s+failed/i) ?? r.match(/Failures?:\s*(\d+)/i);
    if (m) return parseInt(m[1], 10);
    // "0 failed" pattern: if total passed = total, return 0
    if (/\d+\s+passed/.test(r) && !/ failed/.test(r)) return 0;
  }
  return null;
}

export function extractCommitCount(stats: PhaseStats): number | null {
  for (const r of stats.lastBashResults) {
    // "3 files changed" in git output, or "git log" count
    const m = r.match(/\[.*?\s+([a-f0-9]{7,})\]\s/);
    if (m) return 1; // at least 1 commit
    const logM = r.match(/^commit\s+[a-f0-9]{40}/gm);
    if (logM) return logM.length;
  }
  return null;
}

export function extractBranch(stats: PhaseStats): string | null {
  for (const r of stats.lastBashResults) {
    // "On branch my-branch" or "* my-branch"
    const m = r.match(/On branch\s+(\S+)/i) ?? r.match(/\*\s+(\S+)/);
    if (m) return m[1];
  }
  for (const t of stats.assistantTexts) {
    const m = t.match(/branch[`\s]+([a-zA-Z0-9/_-]+)/i);
    if (m) return m[1];
  }
  return null;
}
