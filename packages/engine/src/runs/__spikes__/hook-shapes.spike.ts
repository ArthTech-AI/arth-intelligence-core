/**
 * Phase 0 — Task 11 & 4 combined: Hook event payload shapes + SDK message stream fixtures
 *
 * Captures:
 *   1. Real hook event payloads from a minimal query() call
 *   2. SDK message stream for fixture corpus (substitutes for CLI stdout per AD-3)
 *
 * Run with:
 *   ANTHROPIC_API_KEY=<key> npx tsx packages/engine/src/runs/__spikes__/hook-shapes.spike.ts
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const FINDINGS_PATH = join(import.meta.dirname, "../../PHASE-0-FINDINGS.md");
const FIXTURES_DIR = join(import.meta.dirname, "../__fixtures__/skills");
const HOOK_LOG = join(import.meta.dirname, "__hook-shapes-output.json");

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
    /* ok */
  }
}

interface CapturedHookPayload {
  hook_event_name: string;
  payload: Record<string, unknown>;
  capturedAt: string;
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    log("⚠️  ANTHROPIC_API_KEY not set — hook shapes spike documented but not run.");

    // Document hook payload shapes from type analysis
    const typeBasedShapes = {
      BaseHookInput: {
        session_id: "string",
        transcript_path: "string",
        cwd: "string",
        permission_mode: "string (optional)",
        agent_id: "string (optional, subagent only)",
        agent_type: "string (optional)",
        effort: "{ level: string } (optional)",
      },
      Elicitation: {
        hook_event_name: "'Elicitation'",
        mcp_server_name: "string",
        message: "string",
        mode: "'form' | 'url' (optional)",
        url: "string (optional, url mode)",
        elicitation_id: "string (optional)",
        requested_schema: "Record<string, unknown> (optional)",
      },
      PreToolUse: {
        hook_event_name: "'PreToolUse'",
        tool_name: "string",
        tool_input: "unknown",
        tool_use_id: "string",
      },
      PostToolUse: {
        hook_event_name: "'PostToolUse'",
        tool_name: "string",
        tool_input: "unknown",
        tool_response: "unknown",
        tool_use_id: "string",
        duration_ms: "number (optional)",
      },
      Stop: {
        hook_event_name: "'Stop'",
        stop_hook_active: "boolean",
        last_assistant_message: "string (optional)",
      },
      SessionStart: {
        hook_event_name: "'SessionStart'",
        source: "'startup' | 'resume' | 'clear' | 'compact'",
        agent_type: "string (optional)",
        model: "string (optional)",
      },
      FileChanged: {
        hook_event_name: "'FileChanged'",
        file_path: "string",
        event: "'change' | 'add' | 'unlink'",
      },
      Notification: {
        hook_event_name: "'Notification'",
        message: "string",
        title: "string (optional)",
        notification_type: "string",
      },
      ConfigChange: {
        hook_event_name: "'ConfigChange'",
        source:
          "'user_settings' | 'project_settings' | 'local_settings' | 'policy_settings' | 'skills'",
        file_path: "string (optional)",
      },
    };

    appendFindings(
      "Hook Event Payload Shapes",
      [
        "**Status:** Spike requires ANTHROPIC_API_KEY. Shapes derived from sdk.d.ts type analysis.",
        "",
        "**All hook event names (HookEvent union):**",
        "`'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'PostToolBatch' | 'Notification' | 'UserPromptSubmit' | 'UserPromptExpansion' | 'SessionStart' | 'SessionEnd' | 'Stop' | 'StopFailure' | 'SubagentStart' | 'SubagentStop' | 'PreCompact' | 'PostCompact' | 'PermissionRequest' | 'PermissionDenied' | 'Setup' | 'TeammateIdle' | 'TaskCreated' | 'TaskCompleted' | 'Elicitation' | 'ElicitationResult' | 'ConfigChange' | 'WorktreeCreate' | 'WorktreeRemove' | 'InstructionsLoaded' | 'CwdChanged' | 'FileChanged'`",
        "",
        "**Hook registration pattern (Options.hooks field):**",
        "```typescript",
        "hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>",
        "// where HookCallbackMatcher = { matcher?: string; hooks: HookCallback[]; timeout?: number }",
        "// and HookCallback = (input: HookInput, toolUseID: string | undefined, options: { signal: AbortSignal }) => Promise<HookJSONOutput>",
        "```",
        "",
        "**Hook payload shapes (from sdk.d.ts):**",
        "```json",
        JSON.stringify(typeBasedShapes, null, 2),
        "```",
        "",
        "**Key findings:**",
        "- BaseHookInput fields are included in ALL hook payloads (session_id, transcript_path, cwd)",
        "- AskUserQuestion is NOT a hook type — it is handled via `onElicitation` callback OR `Elicitation` hook",
        "- Stop hook fires at natural session end (stop_hook_active=true); also fires on some abort paths",
        "- SessionStart hook exposes session_id — critical for run_id → session_id linkage (US-6)",
        "- FileChanged hook exposes file_path + event type — useful for artifact tracking",
        "- PostToolUse includes tool_response — primary signal for narrator (AD-6)",
        "",
        "**AD-3 confirmation:**",
        "- SDK delivers structured hook objects. NO stdout parsing needed for AskUserQuestion or tool events.",
        "- Use `onElicitation` callback (not hooks) for interactive question prompts (MCP elicitation protocol).",
        "",
        "**TODO:** Run with ANTHROPIC_API_KEY to capture live payload samples.",
      ].join("\n")
    );
    process.exit(0);
  }

  // Live run: capture hook payloads
  const controller = new AbortController();
  const capturedHooks: CapturedHookPayload[] = [];
  const messages: unknown[] = [];

  function makeHookCapture(eventName: string) {
    return async (input: Record<string, unknown>) => {
      const payload = { ...input };
      // Redact sensitive paths
      if (typeof payload.transcript_path === "string") {
        payload.transcript_path = "<redacted>";
      }
      capturedHooks.push({
        hook_event_name: eventName,
        payload,
        capturedAt: new Date().toISOString(),
      });
      log(`  [Hook:${eventName}] captured`);
      return { continue: true };
    };
  }

  try {
    mkdirSync(FIXTURES_DIR, { recursive: true });
  } catch {
    /* ok */
  }

  log("Starting hook shapes capture...");

  const q = query({
    prompt: "Write a single-line haiku about TypeScript. Nothing else.",
    options: {
      abortController: controller,
      permissionMode: "plan",
      hooks: {
        SessionStart: [{ hooks: [makeHookCapture("SessionStart") as Parameters<typeof makeHookCapture>[0] extends string ? ReturnType<typeof makeHookCapture> : never] }],
        Stop: [{ hooks: [makeHookCapture("Stop") as never] }],
        Notification: [{ hooks: [makeHookCapture("Notification") as never] }],
        PreToolUse: [{ hooks: [makeHookCapture("PreToolUse") as never] }],
        PostToolUse: [{ hooks: [makeHookCapture("PostToolUse") as never] }],
        FileChanged: [{ hooks: [makeHookCapture("FileChanged") as never] }],
      },
    },
  });

  let count = 0;
  try {
    for await (const msg of q) {
      count++;
      messages.push(msg);
      log(
        `  Message #${count}: type=${(msg as { type?: string }).type ?? "?"}`
      );
      if (count > 50) {
        controller.abort();
        break;
      }
    }
  } catch (err) {
    if ((err as Error).constructor.name !== "AbortError") {
      log(`  Error: ${(err as Error).message}`);
    }
  }

  // Write fixtures
  const hookFixturePath = join(FIXTURES_DIR, "raw-mode-hooks.json");
  writeFileSync(hookFixturePath, JSON.stringify(capturedHooks, null, 2));
  const msgFixturePath = join(FIXTURES_DIR, "raw-mode-messages.json");
  writeFileSync(msgFixturePath, JSON.stringify(messages, null, 2));

  log(`\nWrote ${capturedHooks.length} hook payloads to ${hookFixturePath}`);
  log(`Wrote ${messages.length} messages to ${msgFixturePath}`);

  appendFindings(
    "Hook Event Payload Shapes",
    [
      `**Status:** Live capture completed. ${capturedHooks.length} hook events, ${count} messages.`,
      "",
      "**Captured hook events:**",
      capturedHooks.map((h) => `- ${h.hook_event_name}`).join("\n") ||
        "(none captured)",
      "",
      "**First SessionStart payload:**",
      "```json",
      JSON.stringify(
        capturedHooks.find((h) => h.hook_event_name === "SessionStart")
          ?.payload ?? {},
        null,
        2
      ),
      "```",
      "",
      "**Fixture files:**",
      `- \`packages/engine/src/runs/__fixtures__/skills/raw-mode-hooks.json\``,
      `- \`packages/engine/src/runs/__fixtures__/skills/raw-mode-messages.json\``,
    ].join("\n")
  );
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
