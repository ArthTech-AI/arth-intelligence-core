/**
 * Bundle manifest reader — reads skill metadata from an installed bundle directory.
 *
 * Bundle layout (discovered from prime@arthai@1.0.127):
 *   <localPath>/
 *     VERSION           — version string (may differ from installed_plugins.json version)
 *     commands/         — skill command definitions (*.md) — key source for slash commands + flags
 *     agents/           — subagent definitions (*.md) with YAML frontmatter
 *     hooks/            — hook scripts + hooks.json
 *     skills/           — legacy skill directory (some bundles; commands/ is canonical)
 *     templates/        — template files
 *
 * Each command file has YAML frontmatter:
 *   ---
 *   name: <command-name>
 *   description: "..."
 *   verifier-hints: '{"input":...,"output":...,"checks":...}'
 *   priority: <number>
 *   trigger: "..."
 *   ---
 *
 * TODO (Phase 2):
 *   - Parse verifier-hints for per-command artifact expectations
 *   - Parse hooks/hooks.json for hook definitions
 *   - Support bundle schema versioning when prime format changes
 *   - Add flag inference from skill body text (for commands with no explicit frontmatter flag list)
 */

import { readFile, readdir, access } from "node:fs/promises";
import { join } from "node:path";
import { constants } from "node:fs";

// ---------------------------------------------------------------------------
// Types (exported — consumed by flag-registry in Phase 2)
// ---------------------------------------------------------------------------

export interface SkillFlag {
  name: string;
  type: "boolean" | "choice" | "text";
  choices?: string[];
  description?: string;
}

export interface SkillManifest {
  /** Slash command name, e.g. "planning" */
  command: string;
  /** Human-readable description */
  description: string;
  /** Parsed flags from frontmatter or body text */
  flags: SkillFlag[];
  /** Agent types this skill spawns (derived from body text references) */
  agents?: string[];
  /** Raw verifier hints JSON string */
  verifierHints?: string;
  /** Priority for disambiguation */
  priority?: number;
  /** Trigger pattern string */
  trigger?: string;
}

export interface BundleManifest {
  name: string;
  version: string;
  localPath: string;
  skills: SkillManifest[];
}

// ---------------------------------------------------------------------------
// Frontmatter parser
// ---------------------------------------------------------------------------

interface CommandFrontmatter {
  name?: string;
  description?: string;
  "verifier-hints"?: string;
  priority?: number | string;
  trigger?: string;
  /** Explicit flag definitions parsed from YAML `flags:` list block */
  flags?: SkillFlag[];
}

/**
 * Parse a YAML list-of-objects block for `flags:`.
 *
 * Handles the indented YAML list format produced by prime bundle skill files:
 *
 *   flags:
 *     - name: --design
 *       type: boolean
 *       description: "Include Design Thinker..."
 *     - name: --mode
 *       type: choice
 *       choices:
 *         - fast
 *         - lite
 *       description: "Mode selection"
 *
 * Returns an empty array if the block is malformed or absent.
 * Falls back to inferFlagsFromDescription() if this returns empty.
 */
function parseFlagsBlock(flagsBlock: string): SkillFlag[] {
  const flags: SkillFlag[] = [];

  // Strategy: use INDENTATION to distinguish top-level items from sub-items.
  // Top-level list items start with minimal indentation (e.g. "  - name: --design")
  // Sub-items (e.g. choices values) have greater indentation ("      - commit").
  //
  // Find the minimum indentation of lines starting with "- " to determine the
  // item-start indent level, then group lines by items.

  const rawLines = flagsBlock.split("\n").filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) return [];

  // Find minimum indentation of list-item lines ("- ") to identify top-level items
  let minItemIndent = Infinity;
  for (const line of rawLines) {
    const match = line.match(/^([ \t]*)- /);
    if (match) {
      const indent = match[1].length;
      if (indent < minItemIndent) minItemIndent = indent;
    }
  }
  if (minItemIndent === Infinity) return [];

  // Group lines into items: a new item starts when we see "- " at the minimum indent
  const itemGroups: string[][] = [];
  let current: string[] | null = null;

  for (const line of rawLines) {
    const isTopLevelItem =
      line.match(/^([ \t]*)- /) !== null &&
      (line.match(/^([ \t]*)- /) ?? [])[1]?.length === minItemIndent;

    if (isTopLevelItem) {
      // Strip the leading whitespace + "- " prefix, keep the rest of the first line
      const firstLineContent = line.trimStart().slice(2).trim();
      current = [firstLineContent];
      itemGroups.push(current);
    } else if (current !== null) {
      // Continuation line: pass it trimmed (for key:value parsing)
      // but preserve enough info to detect sub-list items
      current.push(line.trimStart());
    }
  }

  for (const itemLines of itemGroups) {
    let name: string | undefined;
    let type: SkillFlag["type"] = "boolean";
    let description: string | undefined;
    const choices: string[] = [];
    let inChoices = false;

    for (const lineContent of itemLines) {
      // Detect sub-list item lines (e.g. choices values: "- commit")
      if (lineContent.startsWith("- ")) {
        if (inChoices) {
          const choiceVal = lineContent.slice(2).replace(/^["']|["']$/g, "").trim();
          if (choiceVal) choices.push(choiceVal);
        }
        continue;
      }

      const colonIdx = lineContent.indexOf(":");
      if (colonIdx === -1) continue;

      const key = lineContent.slice(0, colonIdx).trim();
      const rawValue = lineContent.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, "");

      switch (key) {
        case "name":
          name = rawValue;
          inChoices = false;
          break;
        case "type":
          if (rawValue === "boolean" || rawValue === "choice" || rawValue === "text") {
            type = rawValue;
          }
          inChoices = false;
          break;
        case "description":
          description = rawValue;
          inChoices = false;
          break;
        case "choices":
          // "choices:" with empty value starts a sub-list on following lines
          inChoices = true;
          // Inline bracket form: "choices: [fast, lite]"
          if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
            const inner = rawValue.slice(1, -1);
            for (const c of inner.split(",")) {
              const v = c.trim().replace(/^["']|["']$/g, "");
              if (v) choices.push(v);
            }
            inChoices = false;
          }
          break;
        default:
          inChoices = false;
      }
    }

    if (name) {
      const flag: SkillFlag = { name, type };
      if (description) flag.description = description;
      if (choices.length > 0) flag.choices = choices;
      flags.push(flag);
    }
  }

  return flags;
}

function parseFrontmatter(content: string): CommandFrontmatter {
  const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (!frontmatterMatch) return {};

  const block = frontmatterMatch[1];
  const result: CommandFrontmatter = {};

  const lines = block.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) { i++; continue; }

    const key = line.slice(0, colonIdx).trim();
    const rawValue = line.slice(colonIdx + 1).trim();

    // Remove surrounding quotes for scalar values
    const value = rawValue.replace(/^["']|["']$/g, "");

    if (key === "flags") {
      // Collect the indented block that follows "flags:" until a non-indented line
      const flagLines: string[] = [];
      i++;
      while (i < lines.length) {
        const next = lines[i];
        // A top-level key starts with a non-whitespace character (and isn't a list item)
        if (next.length > 0 && !/^[ \t]/.test(next) && !/^[ \t]*-/.test(next)) {
          break;
        }
        flagLines.push(next);
        i++;
      }
      const parsed = parseFlagsBlock(flagLines.join("\n"));
      if (parsed.length > 0) {
        result.flags = parsed;
      }
      continue; // i already advanced
    }

    switch (key) {
      case "name":
        result.name = value;
        break;
      case "description":
        result.description = value;
        break;
      case "verifier-hints":
        result["verifier-hints"] = value;
        break;
      case "priority":
        result.priority = parseInt(value, 10) || 50;
        break;
      case "trigger":
        result.trigger = value;
        break;
    }
    i++;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Flag inference from frontmatter description
// ---------------------------------------------------------------------------

/**
 * Minimal flag inference from the description field.
 * E.g. "Usage: /planning <feature-name> <--fast> <--lite>"
 * Returns a partial SkillFlag[] — Phase 2 will improve with full body parsing.
 */
function inferFlagsFromDescription(description: string): SkillFlag[] {
  const flags: SkillFlag[] = [];

  // Match patterns like [--flag-name] or <--flag-name>
  const boolFlagPattern = /[\[<](--[\w-]+)[\]>]/g;
  let match: RegExpExecArray | null;

  while ((match = boolFlagPattern.exec(description)) !== null) {
    const flagName = match[1];
    // Skip positional args like <feature-name>
    if (!flagName.startsWith("--")) continue;
    if (flags.some((f) => f.name === flagName)) continue;
    flags.push({ name: flagName, type: "boolean" });
  }

  return flags;
}

// ---------------------------------------------------------------------------
// Agent reference extraction
// ---------------------------------------------------------------------------

function extractAgentRefs(content: string): string[] {
  const agentPattern =
    /subagent_type=["']?([\w-]+)["']?|agent(?:_type)?:\s*["']?([\w-]+)["']?/g;
  const agents = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = agentPattern.exec(content)) !== null) {
    const agentName = m[1] ?? m[2];
    if (agentName) agents.add(agentName);
  }
  return Array.from(agents);
}

// ---------------------------------------------------------------------------
// Core reader
// ---------------------------------------------------------------------------

async function readCommandFile(
  commandsDir: string,
  filename: string
): Promise<SkillManifest | null> {
  const filePath = join(commandsDir, filename);
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return null;
  }

  const fm = parseFrontmatter(content);
  if (!fm.name) return null;

  // Prefer explicit flags: block; fall back to regex inference from description.
  const flags =
    fm.flags && fm.flags.length > 0
      ? fm.flags
      : inferFlagsFromDescription(fm.description ?? "");
  const agents = extractAgentRefs(content);

  return {
    command: fm.name,
    description: fm.description ?? "",
    flags,
    agents: agents.length > 0 ? agents : undefined,
    verifierHints: fm["verifier-hints"],
    priority: typeof fm.priority === "number" ? fm.priority : 50,
    trigger: fm.trigger,
  };
}

/**
 * Read the full bundle manifest from a local bundle path.
 * Returns a manifest with an empty skills array if the path doesn't exist
 * or doesn't have a commands/ directory — intentionally tolerant.
 */
export async function readBundleManifest(
  localPath: string
): Promise<BundleManifest> {
  // Read version
  let version = "unknown";
  try {
    version = (await readFile(join(localPath, "VERSION"), "utf8")).trim();
  } catch {
    // fall through — use unknown
  }

  const nameFromPath = localPath.split("/").at(-1) ?? localPath;

  // Read commands directory
  const commandsDir = join(localPath, "commands");
  let commandFiles: string[] = [];
  try {
    await access(commandsDir, constants.R_OK);
    commandFiles = (await readdir(commandsDir)).filter((f) =>
      f.endsWith(".md")
    );
  } catch {
    // commands/ doesn't exist — empty skills
  }

  const skills: SkillManifest[] = [];
  for (const file of commandFiles) {
    const manifest = await readCommandFile(commandsDir, file);
    if (manifest) skills.push(manifest);
  }

  return {
    name: nameFromPath,
    version,
    localPath,
    skills,
  };
}

/**
 * Get available slash commands from a bundle manifest.
 */
export function getAvailableCommands(manifest: BundleManifest): string[] {
  return manifest.skills.map((s) => s.command);
}

/**
 * Find a specific skill manifest by command name.
 */
export function findSkill(
  manifest: BundleManifest,
  command: string
): SkillManifest | undefined {
  return manifest.skills.find((s) => s.command === command);
}
