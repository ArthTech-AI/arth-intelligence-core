import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * The claude-agents toolkit drops `.claude/.toolkit-setup-done` into a project
 * after install. Use this as the local "is the toolkit installed here?" signal.
 */
export async function isToolkitInstalled(projectPath: string | null | undefined): Promise<boolean> {
  if (!projectPath) return false;
  try {
    const marker = path.resolve(projectPath, ".claude", ".toolkit-setup-done");
    const stat = await fs.stat(marker);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * The toolkit's HTML wiki feature emits `.claude/html-wiki/index.html`.
 */
export async function wikiIndexExists(projectPath: string | null | undefined): Promise<boolean> {
  if (!projectPath) return false;
  try {
    const indexPath = path.resolve(projectPath, ".claude", "html-wiki", "index.html");
    const stat = await fs.stat(indexPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

// ─── Artifact index (fallback when html-wiki/index.html is absent) ───────────

export interface WikiArtifact {
  name: string;
  /** Path relative to the project root, e.g. ".claude/plans/foo.md". */
  relPath: string;
  modifiedAt: number;
  sizeBytes: number;
}

export interface WikiArtifactGroup {
  /** Stable key, e.g. "plans". */
  key: string;
  /** Display label, e.g. "Plans". */
  label: string;
  /** Source directory relative to the project root. */
  source: string;
  /** Short one-liner shown under the group title. */
  hint: string;
  artifacts: WikiArtifact[];
}

interface GroupSpec {
  key: string;
  label: string;
  /** Directory relative to the project root. */
  dir: string;
  /** Description for the UI. */
  hint: string;
  /** File extensions to include (lowercased, with dot). */
  extensions: string[];
  /** Recurse into subdirectories. */
  recursive: boolean;
}

const GROUPS: GroupSpec[] = [
  {
    key: "plans",
    label: "Plans",
    dir: ".claude/plans",
    hint: "Implementation and execution plans",
    extensions: [".md"],
    recursive: false,
  },
  {
    key: "specs",
    label: "Specs",
    dir: ".claude/specs",
    hint: "Design briefs and technical specifications",
    extensions: [".md"],
    recursive: false,
  },
  {
    key: "knowledge",
    label: "Knowledge Base",
    dir: ".claude/knowledge",
    hint: "Conventions, domain rules, vocabulary, patterns",
    extensions: [".md"],
    recursive: true,
  },
  {
    key: "wikis",
    label: "Topic Wikis",
    dir: ".claude/wikis",
    hint: "LLM-built topic wikis",
    extensions: [".md"],
    recursive: true,
  },
  {
    key: "analysis",
    label: "Analysis",
    dir: ".claude/analysis",
    hint: "Investigation reports and audits",
    extensions: [".md"],
    recursive: false,
  },
];

async function collectFiles(
  rootDir: string,
  spec: GroupSpec,
): Promise<WikiArtifact[]> {
  const absDir = path.resolve(rootDir, spec.dir);
  const out: WikiArtifact[] = [];
  const stack: string[] = [absDir];
  const allowed = new Set(spec.extensions);

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // missing directory — silently skip
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (spec.recursive) stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!allowed.has(path.extname(entry.name).toLowerCase())) continue;
      try {
        const stat = await fs.stat(abs);
        out.push({
          name: entry.name,
          relPath: path.relative(rootDir, abs),
          modifiedAt: stat.mtimeMs,
          sizeBytes: stat.size,
        });
      } catch {
        // skip files we can't stat
      }
    }
  }

  out.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return out;
}

/**
 * Enumerate the canonical .claude/ artifact directories for a project and
 * return them grouped. Used by the Wiki page when the toolkit's html-wiki
 * index is not (yet) generated.
 *
 * Empty groups are still returned so the UI can render a complete map of
 * "what could go here" — the user gets the structure even before any
 * artifacts exist.
 */
export async function listProjectArtifacts(
  projectPath: string | null | undefined,
): Promise<WikiArtifactGroup[]> {
  if (!projectPath) return [];
  return Promise.all(
    GROUPS.map(async (spec) => ({
      key: spec.key,
      label: spec.label,
      source: spec.dir,
      hint: spec.hint,
      artifacts: await collectFiles(projectPath, spec),
    })),
  );
}
