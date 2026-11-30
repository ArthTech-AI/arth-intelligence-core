import { readFileSync, existsSync } from "fs";
import { join, dirname, basename } from "path";
import { homedir } from "os";
import matter from "gray-matter";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AgentDefinition {
  name: string;
  description: string;
  tools: string[];
  model: string;
  body: string;
  sourcePath: string;
}

export interface SkillDefinition {
  name: string;
  description: string;
  body: string;
  sourcePath: string;
  isDir: boolean;
}

export interface HookDefinition {
  name: string;
  filename: string;
  hookType: "UserPromptSubmit" | "PreToolUse" | "PostToolUse";
  content: string;
  sourcePath: string;
}

export interface ParsedManifest {
  agents: AgentDefinition[];
  skills: SkillDefinition[];
  hooks: HookDefinition[];
}

// ─── Toolkit Path Resolution ──────────────────────────────────────────────────

export function resolveToolkitPath(configToolkitPath?: string): string {
  if (process.env.CLAUDE_AGENTS_PATH) {
    return process.env.CLAUDE_AGENTS_PATH;
  }
  if (configToolkitPath) {
    return configToolkitPath;
  }
  return join(homedir(), ".claude-agents");
}

// ─── File Parsers ─────────────────────────────────────────────────────────────

export function parseAgentFile(filePath: string): AgentDefinition {
  const content = readFileSync(filePath, "utf-8");
  const parsed = matter(content);

  const fm = parsed.data as Record<string, unknown>;

  const name =
    typeof fm["name"] === "string"
      ? fm["name"]
      : basename(filePath, ".md");

  const description =
    typeof fm["description"] === "string" ? fm["description"] : "";

  const model =
    typeof fm["model"] === "string" ? fm["model"] : "sonnet";

  let tools: string[] = [];
  if (typeof fm["tools"] === "string") {
    tools = fm["tools"]
      .split(",")
      .map((t: string) => t.trim())
      .filter(Boolean);
  } else if (Array.isArray(fm["tools"])) {
    tools = fm["tools"].map(String);
  }

  return {
    name,
    description,
    tools,
    model,
    body: parsed.content.trim(),
    sourcePath: filePath,
  };
}

export function parseSkillFile(dirOrPath: string): SkillDefinition {
  const isDir = !dirOrPath.endsWith(".md");

  let filePath: string;
  if (isDir) {
    filePath = join(dirOrPath, "SKILL.md");
  } else {
    filePath = dirOrPath;
  }

  if (!existsSync(filePath)) {
    const dirName = basename(dirOrPath);
    console.warn(`[clade] Warning: SKILL.md not found at ${filePath} — skill "${dirName}" will have empty body`);
    return {
      name: dirName,
      description: `${dirName} skill`,
      body: "",
      sourcePath: dirOrPath,
      isDir,
    };
  }

  const content = readFileSync(filePath, "utf-8");
  const parsed = matter(content);
  const fm = parsed.data as Record<string, unknown>;

  const name =
    typeof fm["name"] === "string"
      ? fm["name"]
      : basename(dirOrPath, ".md");

  const description =
    typeof fm["description"] === "string" ? fm["description"] : "";

  return {
    name,
    description,
    body: parsed.content.trim(),
    sourcePath: dirOrPath,
    isDir,
  };
}

function inferHookType(
  filename: string,
): "UserPromptSubmit" | "PreToolUse" | "PostToolUse" {
  const base = basename(filename, ".sh").toLowerCase();

  // Check explicit prefixes first
  if (base.startsWith("pre-")) return "PreToolUse";
  if (base.startsWith("post-")) return "PostToolUse";

  // Special cases from the actual hooks
  if (base === "triage-router") return "UserPromptSubmit";
  if (base === "session-bootstrap") return "UserPromptSubmit";
  if (base.startsWith("sync-")) return "UserPromptSubmit";

  // Check header comment for hook type hint
  return "PreToolUse";
}

export function parseHookFile(filePath: string): HookDefinition {
  const content = existsSync(filePath) ? readFileSync(filePath, "utf-8") : "";
  const filename = basename(filePath);
  const name = basename(filename, ".sh");
  const hookType = inferHookType(filename);

  return {
    name,
    filename,
    hookType,
    content,
    sourcePath: filePath,
  };
}

// ─── Manifest Parser ──────────────────────────────────────────────────────────

export function parseManifest(
  manifestPath: string,
  toolkitPath?: string,
): ParsedManifest {
  const content = readFileSync(manifestPath, "utf-8");
  const lines = content.split("\n");

  const resolvedToolkitPath = toolkitPath ?? dirname(manifestPath);

  const result: ParsedManifest = {
    agents: [],
    skills: [],
    hooks: [],
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    // Skip comments and blank lines
    if (!line || line.startsWith("#")) continue;

    const spaceIdx = line.indexOf(" ");
    if (spaceIdx === -1) continue;

    const type = line.slice(0, spaceIdx).trim();
    const relativePath = line.slice(spaceIdx + 1).trim();
    const fullPath = join(resolvedToolkitPath, relativePath);

    switch (type) {
      case "agent": {
        if (existsSync(fullPath)) {
          result.agents.push(parseAgentFile(fullPath));
        }
        break;
      }

      case "skill": {
        if (existsSync(fullPath)) {
          result.skills.push(parseSkillFile(fullPath));
        }
        break;
      }

      case "skill-dir": {
        if (existsSync(fullPath)) {
          result.skills.push(parseSkillFile(fullPath));
        }
        break;
      }

      case "hook": {
        if (existsSync(fullPath)) {
          result.hooks.push(parseHookFile(fullPath));
        }
        break;
      }

      case "railway-skill-dir": {
        // Railway skills — included only when explicitly selected
        // Skip during normal parse (they're included via selection in config)
        break;
      }

      default:
        // Unknown type — skip
        break;
    }
  }

  return result;
}

// ─── Multi-Toolkit Merging ────────────────────────────────────────────────────

export interface ToolkitSource {
  name: string;
  path: string;
  precedence: number;
}

/**
 * Parse and merge manifests from multiple toolkits.
 * Higher-priority toolkits (lower precedence number) win on name collisions.
 * Sources are expected to already be sorted by precedence (lower first = higher priority).
 */
export function mergeManifests(sources: ToolkitSource[]): ParsedManifest {
  const agentMap = new Map<string, AgentDefinition>();
  const skillMap = new Map<string, SkillDefinition>();
  const hookMap = new Map<string, HookDefinition>();

  // Process in precedence order (first entry wins on collision)
  for (const source of sources) {
    const manifestPath = join(source.path, "portable.manifest");
    if (!existsSync(manifestPath)) continue;

    const manifest = parseManifest(manifestPath, source.path);

    for (const agent of manifest.agents) {
      if (!agentMap.has(agent.name)) {
        agentMap.set(agent.name, agent);
      }
    }

    for (const skill of manifest.skills) {
      if (!skillMap.has(skill.name)) {
        skillMap.set(skill.name, skill);
      }
    }

    for (const hook of manifest.hooks) {
      if (!hookMap.has(hook.name)) {
        hookMap.set(hook.name, hook);
      }
    }
  }

  return {
    agents: [...agentMap.values()],
    skills: [...skillMap.values()],
    hooks: [...hookMap.values()],
  };
}

// ─── Filtered Parse ───────────────────────────────────────────────────────────

export interface ManifestFilter {
  agents?: string[]; // agent names to include (undefined = all)
  skills?: string[]; // skill names to include
  hooks?: string[]; // hook filenames to include
}

export function parseManifestFiltered(
  manifestPath: string,
  filter: ManifestFilter,
  toolkitPath?: string,
): ParsedManifest {
  const all = parseManifest(manifestPath, toolkitPath);

  return {
    agents:
      filter.agents !== undefined
        ? all.agents.filter((a) => filter.agents!.includes(a.name))
        : all.agents,
    skills:
      filter.skills !== undefined
        ? all.skills.filter((s) => filter.skills!.includes(s.name))
        : all.skills,
    hooks:
      filter.hooks !== undefined
        ? all.hooks.filter((h) => filter.hooks!.includes(h.filename))
        : all.hooks,
  };
}
