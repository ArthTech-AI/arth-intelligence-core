/**
 * Bundle discovery — reads Claude Code's plugin state to enumerate installed bundles.
 *
 * Source of truth: ~/.claude/plugins/installed_plugins.json (stable schema, version 2)
 * Supplemental:    ~/.claude/plugins/marketplaces/ for marketplace metadata
 *
 * Contract:
 *   - NEVER hardcodes install paths
 *   - NEVER modifies any Claude Code state file
 *   - Returns an empty array (not throws) if the state file is absent
 */

import { readFile, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface InstalledBundle {
  /** Bundle name, e.g. "prime" */
  name: string;
  /** Marketplace key, e.g. "arthai" */
  marketplace: string;
  /** Full marketplace key as stored: "<name>@<marketplace>" */
  pluginKey: string;
  /** Semantic version string or git commit SHA */
  version: string;
  /** Resolved absolute path to the bundle on disk */
  localPath: string;
  /** Install scope: 'user' (global) | 'project' (project-scoped) */
  scope: "user" | "project";
  /** Project path for project-scoped installs */
  projectPath?: string;
  /** ISO8601 timestamp of last update */
  lastUpdated?: string;
}

// ---------------------------------------------------------------------------
// Raw schema (version 2 of installed_plugins.json)
// ---------------------------------------------------------------------------

interface RawPluginEntry {
  scope: "user" | "project";
  installPath: string;
  version: string;
  installedAt?: string;
  lastUpdated?: string;
  gitCommitSha?: string;
  projectPath?: string;
}

interface RawInstalledPlugins {
  version: number;
  plugins: Record<string, RawPluginEntry[]>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pluginsRoot(): string {
  return join(homedir(), ".claude", "plugins");
}

function installedPluginsJsonPath(): string {
  return join(pluginsRoot(), "installed_plugins.json");
}

async function readInstalledPluginsJson(): Promise<RawInstalledPlugins | null> {
  const path = installedPluginsJsonPath();
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as RawInstalledPlugins;
    return parsed;
  } catch {
    return null;
  }
}

function parsePluginKey(key: string): { name: string; marketplace: string } {
  // Key format: "<name>@<marketplace>"  e.g. "prime@arthai"
  const atIdx = key.lastIndexOf("@");
  if (atIdx === -1) {
    return { name: key, marketplace: "unknown" };
  }
  return {
    name: key.slice(0, atIdx),
    marketplace: key.slice(atIdx + 1),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Return all installed bundles from Claude Code's plugin state.
 * Returns [] if state file is absent or malformed.
 */
export async function getInstalledBundles(): Promise<InstalledBundle[]> {
  const data = await readInstalledPluginsJson();
  if (!data || typeof data.plugins !== "object") {
    return [];
  }

  const results: InstalledBundle[] = [];

  for (const [pluginKey, entries] of Object.entries(data.plugins)) {
    if (!Array.isArray(entries) || entries.length === 0) continue;

    const { name, marketplace } = parsePluginKey(pluginKey);

    for (const entry of entries) {
      if (typeof entry.installPath !== "string") continue;

      results.push({
        name,
        marketplace,
        pluginKey,
        version: entry.version ?? "unknown",
        localPath: entry.installPath,
        scope: entry.scope ?? "user",
        projectPath: entry.projectPath,
        lastUpdated: entry.lastUpdated,
      });
    }
  }

  return results;
}

/**
 * Returns true if ~/.claude-agents exists AND is a symlink.
 * Used for telemetry to distinguish internal-dev installs from customer installs.
 * NEVER affects behavior — telemetry only.
 */
export async function isInternalDevInstall(): Promise<boolean> {
  const claudeAgentsPath = join(homedir(), ".claude-agents");
  try {
    const stat = await lstat(claudeAgentsPath);
    return stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * List known marketplace names from ~/.claude/plugins/marketplaces/
 */
export async function listKnownMarketplaces(): Promise<string[]> {
  const marketplacesDir = join(pluginsRoot(), "marketplaces");
  try {
    const entries = await readdir(marketplacesDir);
    return entries;
  } catch {
    return [];
  }
}
