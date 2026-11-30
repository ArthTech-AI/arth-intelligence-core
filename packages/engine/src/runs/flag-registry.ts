/**
 * Flag registry — source of truth for per-skill flags.
 * Backed by bundle-manifest.ts; loaded once at run start and cached.
 *
 * Conflict pairs (hardcoded for now):
 *   - --frontend-only vs --backend-only
 *   - --no-redteam vs --redteam-strict vs --redteam-once (any two)
 *   - --lite vs --lite-strict
 */

import { readBundleManifest } from "./bundle-manifest.js";
import type { SkillFlag, BundleManifest } from "./bundle-manifest.js";
import type { InstalledBundle } from "./bundle-discovery.js";

// ─── Conflict pairs ──────────────────────────────────────────────────────────

// Pairs that cannot coexist. Represented as sets for easy lookup.
const CONFLICT_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["--frontend-only", "--backend-only"],
  ["--no-redteam", "--redteam-strict", "--redteam-once"],
  ["--lite", "--lite-strict"],
];

function findConflicts(flags: string[]): string[] {
  const flagSet = new Set(flags);
  const conflicts: string[] = [];

  for (const group of CONFLICT_GROUPS) {
    const matches = group.filter((f) => flagSet.has(f));
    if (matches.length > 1) {
      // Return all conflicting flags in this group
      for (const m of matches) {
        if (!conflicts.includes(m)) conflicts.push(m);
      }
    }
  }
  return conflicts;
}

// ─── Shell-injection guard ───────────────────────────────────────────────────

const SAFE_FLAG_PATTERN = /^--[\w-]+(?:=[\w,.-]+)?$/;

function isSafeFlag(flag: string): boolean {
  return SAFE_FLAG_PATTERN.test(flag);
}

// ─── FlagRegistry ────────────────────────────────────────────────────────────

export class FlagRegistry {
  private skillFlagsMap = new Map<string, SkillFlag[]>();
  private loaded = false;

  constructor(private readonly bundles: InstalledBundle[]) {}

  /**
   * Load manifests from each installed bundle.
   * Call once at runner startup; subsequent calls are no-ops.
   */
  async load(): Promise<void> {
    if (this.loaded) return;

    const manifests: BundleManifest[] = [];
    for (const bundle of this.bundles) {
      try {
        const manifest = await readBundleManifest(bundle.localPath);
        manifests.push(manifest);
      } catch {
        // Bundle manifest unreadable — skip gracefully
      }
    }

    for (const manifest of manifests) {
      for (const skill of manifest.skills) {
        const existing = this.skillFlagsMap.get(skill.command) ?? [];
        // Merge — later bundles can supplement flags from earlier ones
        const merged = [...existing];
        for (const flag of skill.flags) {
          if (!merged.some((f) => f.name === flag.name)) {
            merged.push(flag);
          }
        }
        this.skillFlagsMap.set(skill.command, merged);
      }
    }

    this.loaded = true;
  }

  /**
   * Get the registered flags for a skill command.
   * Returns [] if the skill is unknown or has no flags.
   */
  getFlags(skill: string): SkillFlag[] {
    return this.skillFlagsMap.get(skill) ?? [];
  }

  /**
   * Validate a set of flag strings against the registry for a skill.
   *
   * Returns:
   *   { ok: true }                         — all flags valid, no conflicts
   *   { ok: false, unknown: [], conflicting: [] } — validation failed
   *
   * Also checks for shell-injection attempts in flag values.
   */
  validate(
    skill: string,
    flags: string[]
  ):
    | { ok: true }
    | { ok: false; unknown: string[]; conflicting: string[] } {
    const knownFlags = this.getFlags(skill);
    const knownNames = new Set(knownFlags.map((f) => f.name));

    // Check for unsafe flags (shell injection attempt)
    const unsafeFlags = flags.filter((f) => !isSafeFlag(f));
    if (unsafeFlags.length > 0) {
      return { ok: false, unknown: unsafeFlags, conflicting: [] };
    }

    // Normalize: strip flag value (--mode=fast → --mode) for lookup
    const flagNames = flags.map((f) => {
      const eqIdx = f.indexOf("=");
      return eqIdx >= 0 ? f.slice(0, eqIdx) : f;
    });

    // Find unknown flags
    // If registry has no flags for this skill (not yet discovered), skip unknown check
    const unknown =
      knownNames.size > 0 ? flagNames.filter((f) => !knownNames.has(f)) : [];

    // Find conflicts
    const conflicting = findConflicts(flagNames);

    if (unknown.length > 0 || conflicting.length > 0) {
      return { ok: false, unknown, conflicting };
    }

    return { ok: true };
  }

  /** Whether the registry has been loaded. */
  isLoaded(): boolean {
    return this.loaded;
  }

  /** Test helper — reset state. */
  reset(): void {
    this.skillFlagsMap.clear();
    this.loaded = false;
  }
}
