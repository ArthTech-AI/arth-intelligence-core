/**
 * Phase 0 — Task 2: SDK abort/iterator spike
 *
 * Tests AbortController semantics with @anthropic-ai/claude-agent-sdk query().
 * Requires ANTHROPIC_API_KEY to run.
 *
 * Questions answered:
 *   1. Does abort take effect mid-iteration?
 *   2. What does the iterator yield on abort (error vs clean return)?
 *   3. Does the SDK emit a Stop hook before aborting?
 *   4. Do any subprocesses remain alive after abort?
 *
 * Run with:
 *   ANTHROPIC_API_KEY=<key> npx tsx packages/engine/src/runs/__spikes__/sdk-abort.spike.ts
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { execSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const FINDINGS_PATH = join(
  import.meta.dirname,
  "../../PHASE-0-FINDINGS.md"
);

function log(msg: string) {
  console.log(msg);
}

function appendFindings(section: string, content: string) {
  try {
    appendFileSync(
      FINDINGS_PATH,
      `\n## ${section}\n\n${content}\n`,
      "utf8"
    );
  } catch {
    // Findings file may not exist yet — that's OK during a standalone spike run
  }
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    log("⚠️  ANTHROPIC_API_KEY not set — spike documented but not run.");
    log(
      "Spike script written. Set ANTHROPIC_API_KEY and re-run to capture live results."
    );
    appendFindings(
      "SDK Abort Semantics",
      [
        "**Status:** Spike requires ANTHROPIC_API_KEY (not set in current environment).",
        "",
        "**Spike design:**",
        "- Calls `query({ prompt: 'say hello and count to 10 slowly' })` with `permissionMode: 'plan'`",
        "- Iterates async iterator; after 2 messages calls `controller.abort()`",
        "- Observes whether iterator throws AbortError, returns cleanly, or yields a special event",
        "- Checks for Stop hook emission and subprocess survival",
        "",
        "**SDK type contract (from sdk.d.ts):**",
        "- `Options.abortController?: AbortController` — the SDK reads the signal",
        "- `Query` is an `AsyncIterable<SDKMessage>`",
        "- `AbortError extends Error` is exported — iterator likely throws this on abort",
        "",
        "**Expected behavior (from type analysis):**",
        "- The SDK's `query()` accepts `AbortController` in `options.abortController`",
        "- When aborted mid-iteration, the iterator should throw `AbortError` (exported class)",
        "- The Stop hook may or may not fire depending on subprocess coordination",
        "",
        "**Fallback plan if abort is unreliable:**",
        "- Wrap iterator in a race with an AbortSignal-aware promise",
        "- Use SIGTERM on the subprocess PID (SDK exposes subprocess via iterator metadata)",
        "- Per plan EC-H, cancel during git push returns 423; abort semantics must be reliable",
        "",
        "**TODO:** Run with ANTHROPIC_API_KEY and update this section with observed output.",
      ].join("\n")
    );
    process.exit(0);
  }

  const controller = new AbortController();
  const stopHookFired: boolean[] = [];
  const sessionStartFired: string[] = [];

  log("Starting SDK abort spike...");
  log("Calling query() with AbortController...");

  const startMs = Date.now();
  let messageCount = 0;
  let abortError: unknown = null;
  let iteratorResult: "threw" | "returned" | "unknown" = "unknown";
  let lastMessage: unknown = null;

  const q = query({
    prompt: "Say hello, then count very slowly from 1 to 10, pausing between each number.",
    options: {
      abortController: controller,
      permissionMode: "plan",
      hooks: {
        Stop: [
          {
            hooks: [
              async (input) => {
                stopHookFired.push(true);
                log(`  [Hook:Stop] fired — stop_hook_active=${
                  (input as { stop_hook_active?: boolean }).stop_hook_active
                }`);
                return { continue: true };
              },
            ],
          },
        ],
        SessionStart: [
          {
            hooks: [
              async (input) => {
                const sess = (input as { session_id?: string }).session_id ?? "unknown";
                sessionStartFired.push(sess);
                log(`  [Hook:SessionStart] session_id=${sess}`);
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
      lastMessage = msg;
      log(`  Message #${messageCount}: type=${(msg as { type?: string }).type ?? "unknown"}`);

      if (messageCount >= 2) {
        log(`  Aborting after ${messageCount} messages (elapsed ${Date.now() - startMs}ms)...`);
        controller.abort();
        // Continue iterating to see what the iterator yields post-abort
      }

      if (messageCount >= 10) {
        log("  Safety limit: breaking after 10 messages");
        break;
      }
    }
    iteratorResult = "returned";
    log("  Iterator returned cleanly (no throw)");
  } catch (err) {
    abortError = err;
    iteratorResult = "threw";
    log(`  Iterator threw: ${(err as Error).constructor.name}: ${(err as Error).message}`);
  }

  const elapsedMs = Date.now() - startMs;

  // Check for orphaned subprocesses
  let orphanCheck = "unknown";
  try {
    const psOut = execSync(
      "ps aux | grep -v grep | grep claude | grep -v 'sdk-abort' | wc -l"
    )
      .toString()
      .trim();
    orphanCheck = `${psOut} claude processes found after abort`;
  } catch {
    orphanCheck = "ps check failed";
  }

  const findings = [
    "**Status:** Spike run completed.",
    "",
    `**Messages received before abort:** ${messageCount}`,
    `**Elapsed time:** ${elapsedMs}ms`,
    `**Iterator result:** ${iteratorResult}`,
    `**Abort error type:** ${abortError ? (abortError as Error).constructor.name : "none"}`,
    `**Abort error message:** ${abortError ? (abortError as Error).message : "n/a"}`,
    `**Stop hook fired:** ${stopHookFired.length > 0 ? "YES" : "NO"}`,
    `**SessionStart hook fired:** ${sessionStartFired.length > 0 ? `YES (session_id=${sessionStartFired[0]})` : "NO"}`,
    `**Subprocess orphan check:** ${orphanCheck}`,
    "",
    `**Last message type seen:** ${lastMessage ? (lastMessage as { type?: string }).type ?? "unknown" : "none"}`,
    "",
    "**Conclusion:**",
    iteratorResult === "threw"
      ? `- AbortController abort causes iterator to throw ${(abortError as Error | null)?.constructor?.name}. Wrap calls in try/catch for ${(abortError as Error | null)?.constructor?.name}.`
      : "- AbortController abort causes clean iterator return (no throw). Check 'returned' path in runner loop.",
    `- Stop hook ${stopHookFired.length > 0 ? "DOES" : "does NOT"} fire on abort — ${stopHookFired.length > 0 ? "use Stop hook for cleanup" : "do not rely on Stop hook for abort detection; use try/catch + iterator return value"}.`,
    `- Subprocess orphan risk: ${orphanCheck}`,
  ].join("\n");

  log("\n--- FINDINGS ---");
  log(findings);

  appendFindings("SDK Abort Semantics", findings);
}

main().catch((err) => {
  console.error("Spike fatal error:", err);
  process.exit(1);
});
