/**
 * Phase 0 — Task 3: ARTH_RUN_ID env propagation test
 *
 * Verifies that env vars injected via SDK Options.env are visible to the
 * subprocess (Bash tool) Claude Code runs.
 *
 * Run with:
 *   ANTHROPIC_API_KEY=<key> npx tsx packages/engine/src/runs/__spikes__/env-propagation.spike.ts
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const FINDINGS_PATH = join(
  import.meta.dirname,
  "../../PHASE-0-FINDINGS.md"
);
const TEST_RUN_ID = "run_test_abc123";

function log(msg: string) {
  console.log(msg);
}

function appendFindings(content: string) {
  try {
    appendFileSync(FINDINGS_PATH, `\n## Env Propagation\n\n${content}\n`, "utf8");
  } catch {
    // findings file may not exist standalone
  }
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    log("⚠️  ANTHROPIC_API_KEY not set — env propagation spike documented but not run.");

    appendFindings([
      "**Status:** Spike requires ANTHROPIC_API_KEY (not set in current environment).",
      "",
      "**Spike design:**",
      `- Calls \`query()\` with \`env: {{ ...process.env, ARTH_RUN_ID: '${TEST_RUN_ID}' }}\``,
      "- Prompt instructs Claude to run Bash and echo $ARTH_RUN_ID",
      "- Expected: Bash output contains the run_id",
      "",
      "**SDK type contract (from sdk.d.ts):**",
      "- `Options.env?: { [envVar: string]: string | undefined }` — documented",
      "- `'Defaults to process.env'` — so injecting additional vars is additive",
      "",
      "**Expected behavior:**",
      "- Bash tool subprocess inherits the env dict from Options.env",
      "- `$ARTH_RUN_ID` echoed by Bash should appear in tool output/message stream",
      "- SDK does NOT sanitize env vars unless they conflict with SDK internals",
      "",
      "**Fallback if env propagation fails (per plan EC-9):**",
      "- Write ARTH_RUN_ID to a sidecar file in session dir before spawning query()",
      "- Parser reads sidecar when env block is absent from JSONL session metadata",
      "- Sidecar path: `~/.claude/projects/<hash>/arth-run-sidecar.json`",
      "",
      "**TODO:** Run with ANTHROPIC_API_KEY and update this section with observed output.",
    ].join("\n"));
    process.exit(0);
  }

  const controller = new AbortController();
  const foundRunId: string[] = [];
  let toolOutputs: string[] = [];

  log(`Starting env propagation spike with ARTH_RUN_ID=${TEST_RUN_ID}...`);

  const q = query({
    prompt: `Please run a Bash command that echoes the value of the ARTH_RUN_ID environment variable. Just run: echo $ARTH_RUN_ID`,
    options: {
      abortController: controller,
      permissionMode: "acceptEdits",
      allowedTools: ["Bash"],
      env: {
        ...process.env,
        ARTH_RUN_ID: TEST_RUN_ID,
      },
      hooks: {
        PostToolUse: [
          {
            hooks: [
              async (input) => {
                const i = input as {
                  tool_name?: string;
                  tool_response?: unknown;
                };
                if (i.tool_name === "Bash") {
                  const resp = String(i.tool_response ?? "");
                  toolOutputs.push(resp);
                  log(`  [Hook:PostToolUse:Bash] response=${resp.slice(0, 200)}`);
                  if (resp.includes(TEST_RUN_ID)) {
                    foundRunId.push(resp);
                    log(`  ✅ ARTH_RUN_ID found in Bash output!`);
                    // Once confirmed, abort to save tokens
                    setTimeout(() => controller.abort(), 500);
                  }
                }
                return { continue: true };
              },
            ],
          },
        ],
      },
    },
  });

  let messageCount = 0;
  let aborted = false;
  try {
    for await (const msg of q) {
      messageCount++;
      const type = (msg as { type?: string }).type ?? "unknown";
      log(`  Message #${messageCount}: type=${type}`);
      if (messageCount > 20) {
        controller.abort();
        break;
      }
    }
  } catch (err) {
    if ((err as Error).constructor.name === "AbortError") {
      aborted = true;
    } else {
      log(`  Error: ${(err as Error).message}`);
    }
  }

  const passed = foundRunId.length > 0;

  const findings = [
    `**Status:** Spike run completed.`,
    "",
    `**ARTH_RUN_ID propagated to Bash:** ${passed ? "✅ YES" : "❌ NO"}`,
    `**Messages received:** ${messageCount}`,
    `**Bash tool outputs captured:** ${toolOutputs.length}`,
    `**Aborted cleanly:** ${aborted}`,
    "",
    `**Bash output excerpt:** ${toolOutputs.length > 0 ? toolOutputs[0].slice(0, 500) : "(none)"}`,
    "",
    "**Conclusion:**",
    passed
      ? `- Options.env propagates to Bash subprocess. ARTH_RUN_ID is observable in tool output. ✅ Primary run_id mechanism works.`
      : `- Options.env did NOT propagate to Bash output. Sidecar fallback required (see plan EC-9).`,
  ].join("\n");

  log("\n--- FINDINGS ---");
  log(findings);

  appendFindings(findings);
}

main().catch((err) => {
  console.error("Spike fatal error:", err);
  process.exit(1);
});
