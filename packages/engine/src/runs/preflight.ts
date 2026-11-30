/**
 * Pre-flight checks for the Orchestrate runner.
 *
 * Combines:
 *   - Bundle presence check (getInstalledBundles)
 *   - ANTHROPIC_API_KEY env presence
 *   - Slash command availability within installed bundles
 *
 * Returns a structured PreflightResult that the API layer converts into the
 * appropriate empty-state UI: "Install required" / "API key missing".
 * No licence key is checked (licence gate removed — launch plan §7 Phase 5).
 */

import { getInstalledBundles, type InstalledBundle } from "./bundle-discovery.js";
import { readBundleManifest, getAvailableCommands } from "./bundle-manifest.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PreflightMissing {
  kind: "bundle" | "env" | "command";
  name: string;
  install_command?: string;
  detail?: string;
}

export interface PreflightResult {
  ok: boolean;
  missing: PreflightMissing[];
  /** Bundles found (populated even when ok=false) */
  installedBundles: InstalledBundle[];
  /** Available slash commands across all installed bundles */
  availableCommands: string[];
  /** Whether the machine is an internal-dev install */
  internalDev: boolean;
}

// ---------------------------------------------------------------------------
// Bundle-to-marketplace mapping
// ---------------------------------------------------------------------------

/**
 * Known bundle requirements for each orchestrate phase.
 * Key = phase name, value = required bundle names.
 *
 * TODO (Phase 2): Derive this from the phase→command mapping in runner.ts
 * rather than hardcoding. For Phase 0 it's sufficient to have the prime bundle.
 */
const PHASE_BUNDLE_MAP: Record<string, string[]> = {
  planning: ["prime"],
  implement: ["prime"],
  qa: ["prime"],
  "review-pr": ["prime"],
  ship: ["prime"],
};

const BUNDLE_INSTALL_COMMANDS: Record<string, string> = {
  prime: "/plugin install prime@arth-sarathi",
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getRequiredBundles(requiredPhases: string[]): Set<string> {
  const required = new Set<string>();
  for (const phase of requiredPhases) {
    const bundles = PHASE_BUNDLE_MAP[phase] ?? [];
    for (const b of bundles) required.add(b);
  }
  return required;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run all pre-flight checks.
 *
 * @param requiredBundles - Bundle names that must be installed (e.g. ["prime"])
 * @param requiredCommands - Slash command names that must exist (e.g. ["planning", "implement"])
 * @param _cwd - Unused; kept for call-site compatibility
 */
export async function runPreflight(
  requiredBundles: string[],
  requiredCommands?: string[],
  _cwd?: string
): Promise<PreflightResult> {
  const missing: PreflightMissing[] = [];

  // 1. Check ANTHROPIC_API_KEY
  if (!process.env.ANTHROPIC_API_KEY) {
    missing.push({
      kind: "env",
      name: "ANTHROPIC_API_KEY",
      detail:
        "Set ANTHROPIC_API_KEY in your environment before starting a run.",
    });
  }

  // 2. Check installed bundles
  const installedBundles = await getInstalledBundles();
  const installedNames = new Set(installedBundles.map((b) => b.name));

  for (const required of requiredBundles) {
    if (!installedNames.has(required)) {
      missing.push({
        kind: "bundle",
        name: required,
        install_command:
          BUNDLE_INSTALL_COMMANDS[required] ??
          `/plugin install ${required}@arth-sarathi`,
        detail: `Bundle '${required}' is not installed. Install it with the command above.`,
      });
    }
  }

  // 3. Collect available commands from installed bundles
  const availableCommands: string[] = [];
  for (const bundle of installedBundles) {
    try {
      const manifest = await readBundleManifest(bundle.localPath);
      const commands = getAvailableCommands(manifest);
      for (const cmd of commands) {
        if (!availableCommands.includes(cmd)) {
          availableCommands.push(cmd);
        }
      }
    } catch {
      // Non-fatal: bundle manifest unreadable — skip
    }
  }

  // 4. Check required commands
  const commandsToCheck = requiredCommands ?? [];
  for (const cmd of commandsToCheck) {
    if (!availableCommands.includes(cmd)) {
      missing.push({
        kind: "command",
        name: cmd,
        detail: `Slash command '/${cmd}' not found in any installed bundle. Ensure the required bundle is installed.`,
      });
    }
  }

  // 5. Internal-dev detection (telemetry only)
  const { isInternalDevInstall } = await import("./bundle-discovery.js");
  const internalDev = await isInternalDevInstall();

  return {
    ok: missing.length === 0,
    missing,
    installedBundles,
    availableCommands,
    internalDev,
  };
}

/**
 * Derive required bundles from a list of planned phases.
 * Convenience wrapper for the runner.
 */
export function getRequiredBundlesForPhases(phases: string[]): string[] {
  return Array.from(getRequiredBundles(phases));
}

/**
 * Convenience: run preflight for the standard orchestrate phase chain.
 */
export async function runStandardPreflight(cwd?: string): Promise<PreflightResult> {
  const standardPhases = ["planning", "implement", "qa", "review-pr", "ship"];
  const requiredBundles = getRequiredBundlesForPhases(standardPhases);
  const requiredCommands = standardPhases;
  return runPreflight(requiredBundles, requiredCommands, cwd);
}

/**
 * Get available slash commands across all installed bundles.
 */
export async function getAvailableSlashCommands(): Promise<string[]> {
  const installedBundles = await getInstalledBundles();
  const commands: string[] = [];

  for (const bundle of installedBundles) {
    try {
      const manifest = await readBundleManifest(bundle.localPath);
      const bundleCommands = getAvailableCommands(manifest);
      for (const cmd of bundleCommands) {
        if (!commands.includes(cmd)) commands.push(cmd);
      }
    } catch {
      // skip unreadable bundles
    }
  }

  return commands;
}
