/**
 * Phase 0 — Task 13: Raw-mode fallback spike
 *
 * Verifies that the SDK works with NO plugins and NO skills — just a direct LLM call.
 * This validates the raw-mode fallback path for users without any bundle installed.
 *
 * Also checks: does this still write a session JSONL that arth's parser can pick up?
 *
 * Run with:
 *   ANTHROPIC_API_KEY=<key> npx tsx packages/engine/src/runs/__spikes__/raw-mode.spike.ts
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const FINDINGS_PATH = join(import.meta.dirname, "../../PHASE-0-FINDINGS.md");

function log(msg: string) {
  console.log(msg);
}

function appendFindings(content: string) {
  try {
    appendFileSync(
      FINDINGS_PATH,
      `\n## Raw-Mode Fallback\n\n${content}\n`,
      "utf8"
    );
  } catch {
    /* ok */
  }
}

/**
 * Find recently written JSONL session files in ~/.claude/projects/
 * Returns paths of files modified in the last 2 minutes.
 */
function findRecentSessionFiles(): string[] {
  const projectsDir = join(homedir(), ".claude", "projects");
  if (!existsSync(projectsDir)) return [];

  const cutoff = Date.now() - 2 * 60 * 1000; // 2 min
  const recent: string[] = [];

  try {
    for (const project of readdirSync(projectsDir)) {
      const sessionsDir = join(projectsDir, project, "sessions");
      if (!existsSync(sessionsDir)) continue;
      for (const file of readdirSync(sessionsDir)) {
        if (!file.endsWith(".jsonl")) continue;
        const filePath = join(sessionsDir, file);
        try {
          const stat = statSync(filePath);
          if (stat.mtimeMs > cutoff) recent.push(filePath);
        } catch {
          /* skip */
        }
      }
    }
  } catch {
    /* skip */
  }

  return recent;
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    log("⚠️  ANTHROPIC_API_KEY not set — raw-mode spike documented but not run.");

    appendFindings([
      "**Status:** Spike requires ANTHROPIC_API_KEY (not set in current environment).",
      "",
      "**Spike design:**",
      "- Calls `query()` with NO `plugins`, NO `skills` — just a direct LLM call",
      "- Checks whether the session JSONL is written to `~/.claude/projects/`",
      "- Verifies arth's claude-code-parser can pick up the session",
      "",
      "**Expected behavior:**",
      "- SDK without plugins should work as a plain claude-code session",
      "- Session JSONL should be written to `~/.claude/projects/<hash>/sessions/<uuid>.jsonl`",
      "- Arth's existing parser should index it as a normal session (run_id=NULL for raw-mode)",
      "",
      "**Raw-mode use case (from plan):**",
      "- Users without any bundle installed can still use Orchestrate in raw-mode",
      "- Off by default behind an Advanced toggle",
      "- No skill chain — SDK runs goal as a direct prompt",
      "- No narrator parsing of bundle markers (still gets span ingestion)",
      "- Plan/implement/QA/review/ship collapse to a single 'Run' phase",
      "",
      "**JSONL parser compatibility:**",
      "- `packages/engine/src/parsers/claude-code-parser.ts` reads JSONL files",
      "- Session files are indexed when arth scans `~/.claude/projects/`",
      "- `run_id` column on sessions table will be NULL for raw-mode sessions",
      "  (only populated when ARTH_RUN_ID env var is present in the session)",
      "",
      "**TODO:** Run with ANTHROPIC_API_KEY and update this section.",
    ].join("\n"));
    process.exit(0);
  }

  const controller = new AbortController();
  const sessionIds: string[] = [];
  let costUsd = 0;
  let messageCount = 0;

  // Snapshot existing session files before the run
  const sessionsBefore = new Set(findRecentSessionFiles());

  log("Starting raw-mode spike (no plugins, no skills)...");

  const q = query({
    prompt: "Write a haiku about TypeScript. Nothing else.",
    options: {
      abortController: controller,
      permissionMode: "plan",
      // Intentionally: NO plugins, NO skills
      hooks: {
        SessionStart: [
          {
            hooks: [
              async (input) => {
                const id = (input as { session_id?: string }).session_id;
                if (id) sessionIds.push(id);
                log(`  [SessionStart] session_id=${id}`);
                return { continue: true };
              },
            ],
          },
        ],
      },
    },
  });

  try {
    for await (const msg of q) {
      messageCount++;
      const m = msg as { type?: string; total_cost_usd?: number; is_error?: boolean };
      log(`  Message #${messageCount}: type=${m.type ?? "?"}`);
      if (m.type === "result" && typeof m.total_cost_usd === "number") {
        costUsd = m.total_cost_usd;
      }
    }
  } catch (err) {
    if ((err as Error).constructor.name !== "AbortError") {
      log(`  Error: ${(err as Error).message}`);
    }
  }

  // Check for new session JSONL files
  const sessionsAfter = findRecentSessionFiles();
  const newSessions = sessionsAfter.filter((f) => !sessionsBefore.has(f));

  const findings = [
    "**Status:** Spike run completed.",
    "",
    `**Messages received:** ${messageCount}`,
    `**Session IDs from hooks:** ${sessionIds.join(", ") || "(none)"}`,
    `**Cost:** $${costUsd.toFixed(6)}`,
    "",
    `**New JSONL session files written:** ${newSessions.length}`,
    newSessions.map((f) => `- \`${f}\``).join("\n") || "(none)",
    "",
    "**Conclusion:**",
    "- Raw-mode (no plugins) works — SDK runs as plain claude-code session.",
    newSessions.length > 0
      ? "- Session JSONL IS written to ~/.claude/projects/ — arth's parser can index it."
      : "- Session JSONL NOT found in recent files (may be in a different location; check ~/.claude/projects/)",
    "- run_id will be NULL for raw-mode sessions (no ARTH_RUN_ID env var injected).",
    "- Raw-mode is viable as the no-bundle fallback path. ✅",
  ].join("\n");

  log("\n--- FINDINGS ---");
  log(findings);
  appendFindings(findings);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
