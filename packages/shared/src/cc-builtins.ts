/**
 * cc-builtins.ts
 *
 * Static allow-list of Claude Code native tools and built-in slash commands.
 * Used by the CAP owner classifier (Phase 3) to assign owner_bucket='CC' to
 * any span whose tool.name or skill.name resolves to a CC-native primitive
 * before falling through to registry lookup or heuristics.
 *
 * Staleness guard (DA#9): a CI test in packages/engine/src/__tests__/
 * cc-builtins-staleness.test.ts asserts that every distinct tool.name and
 * skill.name observed in the engine test fixtures classifies to a non-'?'
 * bucket or is explicitly listed here.
 *
 * Naming convention:
 *   - Tool names as emitted by Claude Code in JSONL tool_use blocks (PascalCase
 *     for CC internal tools: Read, Write, Edit, Bash, etc.)
 *   - Slash command names as they appear in skill.name spans (kebab-case)
 *   - Special MCP prefixes handled separately by isMcpTool()
 */

// ─── CC Native Tool Names (PascalCase as emitted in JSONL tool_use.name) ──────

const CC_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  // File system tools
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "LS",
  // Shell
  "Bash",
  // Agent / task spawning (dispatch spans — excluded from cost facts by type,
  // but classified CC for ownership if they do appear)
  "Agent",
  "Task",
  // Web
  "WebSearch",
  "WebFetch",
  // Notebook
  "NotebookRead",
  "NotebookEdit",
  // Todo
  "TodoRead",
  "TodoWrite",
  // Skill dispatch wrapper (the tool that invokes a /skill; the skill itself is
  // classified by registry lookup, but the Skill tool_use is CC-native)
  "Skill",
  // Computer use
  "computer",
  "computer_use",
  // Structured output / function calling tool
  "exit_plan_mode",
]);

// ─── CC Built-in Slash Commands (kebab-case, as in skill.name) ───────────────

const CC_BUILTIN_SKILLS: ReadonlySet<string> = new Set([
  // Core built-in commands shipped with CC
  "code-review",
  "security-review",
  "review",
  "init",
  "loop",
  "schedule",
  "run",
  "verify",
  // Plugin/marketplace management command (/plugin, /plugin marketplace …) — a CC
  // built-in command, NOT a skill. Missing here caused issue #169: the otel hook
  // stamped skill.name="plugin" on every tool span after a /plugin command, so a
  // pure conversation rendered as a "Plugin" unit in the Story/DAG.
  "plugin",
  "deep-research",
  "general-purpose",
  // Built-in workflow entry points (also appear as Pascal-case tool subagent_types)
  "Explore",
  "Plan",
  "explore",
  "plan",
  // Native coding workflows
  "code",
  "debug",
  "test",
  "refactor",
  "document",
  "explain",
]);

// ─── CC local / control commands (#296) ──────────────────────────────────────
// Slash commands Claude Code handles itself (settings, context, session control).
// They are not work: a transcript line `<command-name>/model</command-name>` must
// never start a "skill" unit or receive cost. Bare names, as typed after "/".

const CC_LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  "add-dir", "agents", "bashes", "bug", "clear", "compact", "config", "context",
  "cost", "doctor", "exit", "export", "fast", "feedback", "help", "hooks", "ide",
  "keybindings", "login", "logout", "mcp", "memory", "model", "output-style",
  "permissions", "plugin", "privacy-settings", "quit", "release-notes", "resume",
  "rewind", "status", "statusline", "terminal-setup", "theme", "todos", "upgrade",
  "usage", "vim",
]);

/** True for a Claude Code local/control slash command (e.g. "model", "/compact"); never a skill. */
export function isCcLocalCommand(name: string | null | undefined): boolean {
  if (!name) return false;
  return CC_LOCAL_COMMANDS.has(name.trim().replace(/^\//, ""));
}

// ─── Combined Set (union, for single-call lookup) ────────────────────────────

const CC_BUILTINS: ReadonlySet<string> = new Set([
  ...CC_NATIVE_TOOLS,
  ...CC_BUILTIN_SKILLS,
]);

// ─── Public helpers ───────────────────────────────────────────────────────────

/**
 * Returns true when `name` is a CC-native tool (PascalCase from JSONL
 * tool_use.name, e.g. "Read", "Bash", "Agent") or a CC built-in slash command
 * (kebab-case from skill.name, e.g. "code-review", "deep-research").
 *
 * MCP tools (mcp__<server>__<method>) are NOT classified here; use
 * isMcpTool() to detect them separately and assign bucket='3P' or the relevant
 * provider bucket.
 */
export function isCcBuiltin(name: string): boolean {
  return CC_BUILTINS.has(name);
}

/**
 * Returns true when `name` looks like an MCP tool invocation
 * (prefix pattern mcp__<server>__<method>).
 * These are third-party or user-configured integrations — bucket='3P' or 'UC'.
 */
export function isMcpTool(name: string): boolean {
  return name.startsWith("mcp__");
}

/**
 * Returns true when `name` matches the heuristic for a CC native tool:
 * PascalCase, no namespace separator (no "::" or "/"), not in the registry.
 * Supplements the static list for forward-compatibility when Anthropic ships
 * new tools before this list is updated.
 */
export function looksLikeCcNativeTool(name: string): boolean {
  if (CC_BUILTINS.has(name)) return true;
  if (isMcpTool(name)) return false;
  // PascalCase heuristic: starts with uppercase, no namespace, no kebab/slash
  return /^[A-Z][A-Za-z]+$/.test(name) && !name.includes(":") && !name.includes("/");
}

// ─── Exported sets (for tests / serialization) ────────────────────────────────

export { CC_NATIVE_TOOLS, CC_BUILTIN_SKILLS, CC_BUILTINS, CC_LOCAL_COMMANDS };

// ─── Registry metadata ────────────────────────────────────────────────────────

/**
 * The sync timestamp written when the vendored registry was last copied from
 * the claude-agents source. This is a build-time constant baked in by the
 * pnpm sync:owner-registry step — not a runtime Date() call.
 * Consumed by the EC-8 staleness indicator in the dashboard session summary.
 */
export const REGISTRY_SYNCED_AT = "2026-06-07T18:24:59.400Z" as const;
