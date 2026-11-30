import type { HookDefinition } from "../../manifest.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HookBlock {
  pattern: string;
  message: string;
}

export interface HookWarning {
  pattern: string;
  message: string;
}

export interface HookCommand {
  trigger: string;
  command: string;
  description: string;
}

export interface HookRules {
  name: string;
  hookType: string;
  tier: 1 | 2 | 3;
  description: string;
  blocks: HookBlock[];
  warnings: HookWarning[];
  guidance: string[];
  commands: HookCommand[];
}

// ─── Tier Classification ──────────────────────────────────────────────────────

// T1: Full translation — rich, translatable rules
const T1_HOOKS = new Set([
  "triage-router",
  "session-bootstrap",
  "pre-bash-guard",
  "pre-edit-guard",
  "pre-task-context",
]);

// T2: Hybrid — partial translation, some guidance text
const T2_HOOKS = new Set([
  "post-test-summary",
  "post-edit-lint",
  "post-deploy-health",
]);

// T3: No translation — too runtime-specific
const T3_HOOKS = new Set([
  "post-git-state",
  "sync-agents",
  "sync-worktree",
  "sync-railway-worktree",
]);

function getTier(name: string): 1 | 2 | 3 {
  if (T1_HOOKS.has(name)) return 1;
  if (T2_HOOKS.has(name)) return 2;
  if (T3_HOOKS.has(name)) return 3;
  // Default: try T2 for hooks we don't know
  return 2;
}

// ─── Pattern Extractors ───────────────────────────────────────────────────────

/**
 * Extract hard blocks from pre-bash-guard style hooks.
 * Uses line-by-line parsing: looks for echo "⛔ ..." followed within 5 lines by exit 2.
 */
function extractBlocks(content: string): HookBlock[] {
  const blocks: HookBlock[] = [];
  const lines = content.split("\n");
  let pendingMessage = "";
  let pendingPattern = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    // Capture grep pattern for use as block identifier
    const grepMatch = trimmed.match(/grep\s+-[qiE]+[qiE]*\s+'([^']+)'/);
    if (grepMatch) {
      pendingPattern = grepMatch[1] ?? "";
    }

    // Capture block message from echo lines containing ⛔
    if (trimmed.includes("echo") && trimmed.includes("\u26d4")) {
      const msgMatch = trimmed.match(/echo\s+["'](.+?)["']\s*$/);
      if (msgMatch) {
        pendingMessage = msgMatch[1] ?? "";
      }
    }

    // exit 2 closes the block
    if (trimmed === "exit 2" && pendingMessage) {
      blocks.push({
        pattern: pendingPattern || "dangerous-command",
        message: pendingMessage,
      });
      pendingMessage = "";
      pendingPattern = "";
    }

    // Reset on block boundaries
    if (trimmed === "fi" || trimmed === "esac") {
      pendingMessage = "";
    }
  }

  return blocks;
}

/**
 * Extract soft warnings from hooks.
 * Looks for echo "⚠️ ..." without exit 2.
 */
function extractWarnings(content: string): HookWarning[] {
  const warnings: HookWarning[] = [];
  const lines = content.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    // Warning trigger lines
    if (
      trimmed.startsWith('echo "\u26a0\ufe0f') ||
      trimmed.startsWith("echo '\u26a0\ufe0f") ||
      trimmed.startsWith('echo "\u2139\ufe0f') ||
      trimmed.startsWith("echo '\u2139\ufe0f")
    ) {
      const message = trimmed
        .replace(/^echo\s+["']/, "")
        .replace(/["']$/, "");

      // Check it's not followed by exit 2 (which would make it a block)
      let isBlock = false;
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        const next = (lines[j] ?? "").trim();
        if (next === "exit 2") {
          isBlock = true;
          break;
        }
        if (next === "fi" || next === "exit 0") break;
      }

      if (!isBlock) {
        // Find grep pattern in surrounding context
        let pattern = "";
        for (let j = Math.max(0, i - 5); j < i; j++) {
          const prev = lines[j] ?? "";
          const grepMatch = prev.match(/grep\s+-qE\s+'([^']+)'/);
          if (grepMatch) {
            pattern = grepMatch[1] ?? "";
            break;
          }
        }

        warnings.push({
          pattern: pattern || "risky-operation",
          message,
        });
      }
    }

    i++;
  }

  return warnings;
}

/**
 * Extract routing guidance from triage-router style hooks.
 * Returns the key guidance lines.
 */
function extractGuidance(hookName: string, content: string): string[] {
  const guidance: string[] = [];

  switch (hookName) {
    case "triage-router": {
      // Extract SPEED scoring guidance
      guidance.push(
        "ROUTING DECISION: Use the SPEED test before taking any action directly",
      );
      guidance.push("S — Scope: How many files/steps? 1-2 files = defaults, 3+ = toolkit");
      guidance.push("P — Project: Needs CLAUDE.md context? Yes = toolkit agents");
      guidance.push("E — Expertise: Domain-specific? QA/SRE/design/architecture = toolkit agents");
      guidance.push("E — Effort: Multi-turn workflow? PR/deploy/planning = toolkit skills");
      guidance.push("D — Dollars: Cheaper model enough? Haiku/Sonnet agents save cost vs expensive models");
      guidance.push("Score: 0-1 → built-in tools. 2+ → toolkit agent or skill");
      guidance.push(
        "VAGUE/ONBOARDING: If user message is a greeting or under 5 words with no specific task → route to /onboard",
      );
      break;
    }

    case "session-bootstrap": {
      guidance.push(
        "At session start: gather project context (branch, uncommitted files, docker status)",
      );
      guidance.push(
        "Check for active plans in .claude/plans/ directory",
      );
      guidance.push(
        "Check for open PRs and assigned issues if gh is available",
      );
      break;
    }

    case "pre-task-context": {
      guidance.push(
        "When spawning agents: inject project context (branch, docker, alembic status)",
      );
      guidance.push(
        "Skip context injection for lightweight agents like explore-light",
      );
      break;
    }

    case "post-test-summary": {
      guidance.push(
        "After running tests: parse and summarize results from pytest, jest, vitest, playwright",
      );
      guidance.push(
        "Report test counts (passed/failed/errors) in a compact format",
      );
      break;
    }

    case "post-edit-lint": {
      guidance.push(
        "After editing files: run linter on changed files if available",
      );
      guidance.push(
        "Run ruff for Python files, eslint/prettier for TypeScript/JavaScript",
      );
      break;
    }

    case "post-deploy-health": {
      guidance.push(
        "After deploying: run health checks to verify service is up and responding",
      );
      guidance.push(
        "Check HTTP endpoints return expected status codes (200/204)",
      );
      guidance.push(
        "Report deployment failure immediately if health check does not pass within timeout",
      );
      break;
    }

    case "pre-bash-guard": {
      // Guidance for what's NOT blocked (safe alternatives)
      guidance.push(
        "Prefer 'git push origin <branch>' over direct main pushes",
      );
      guidance.push(
        "Use 'git reset --hard HEAD' (reset to current) safely, but avoid reset to other commits",
      );
      guidance.push(
        "Use pnpm/yarn/npm install instead of pip uninstall to manage deps",
      );
      break;
    }

    case "pre-edit-guard": {
      guidance.push(
        "Be cautious when editing lock files — use package manager commands instead",
      );
      guidance.push(
        "Never modify .env files with secrets — use .env.example for templates",
      );
      guidance.push(
        "Do not edit existing migration files — create new migrations instead",
      );
      break;
    }

    default: {
      // Generic guidance extraction from comments
      const commentLines = content
        .split("\n")
        .filter((l) => l.trim().startsWith("#") && !l.includes("!/bin/bash"))
        .map((l) => l.trim().replace(/^#\s*/, ""))
        .filter((l) => l.length > 10 && l.length < 200)
        .slice(0, 5);
      guidance.push(...commentLines);
      break;
    }
  }

  return guidance;
}

/**
 * Extract command shortcuts from hooks like sync hooks.
 */
function extractCommands(
  hookName: string,
  _content: string,
): HookCommand[] {
  const commands: HookCommand[] = [];

  switch (hookName) {
    case "session-bootstrap":
      commands.push({
        trigger: "session start",
        command: "gather project context",
        description: "Auto-injected briefing at conversation start",
      });
      break;

    case "post-git-state":
      commands.push({
        trigger: "after git operations",
        command: "git status",
        description: "Show current git state after operations",
      });
      break;

    case "post-edit-lint":
      commands.push({
        trigger: "after file edit",
        command: "lint changed file",
        description: "Auto-lint after edits",
      });
      break;

    case "sync-agents":
      commands.push({
        trigger: "sync request",
        command: "sync claude-agents toolkit",
        description: "Sync toolkit files to .claude/ directory",
      });
      break;
  }

  return commands;
}

// ─── Main Extractor ───────────────────────────────────────────────────────────

export function extractHookRules(hook: HookDefinition): HookRules {
  const tier = getTier(hook.name);
  const content = hook.content;

  // Extract description from first header comment lines
  const headerLines = content
    .split("\n")
    .filter((l) => l.trim().startsWith("#") && !l.includes("!/bin/bash"))
    .slice(0, 3)
    .map((l) => l.trim().replace(/^#\s*/, ""))
    .join(" ");

  const description = headerLines || `${hook.name} hook`;

  const blocks = tier === 1 ? extractBlocks(content) : [];
  const warnings = tier <= 2 ? extractWarnings(content) : [];
  const guidance = tier <= 2 ? extractGuidance(hook.name, content) : [];
  const commands = extractCommands(hook.name, content);

  return {
    name: hook.name,
    hookType: hook.hookType,
    tier,
    description,
    blocks,
    warnings,
    guidance,
    commands,
  };
}

export function extractAllHookRules(hooks: HookDefinition[]): HookRules[] {
  return hooks.map(extractHookRules);
}
