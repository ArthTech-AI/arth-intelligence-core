/**
 * owner-registry.ts
 *
 * Typed wrapper around the vendored owner-registry.generated.json artifact.
 *
 * Source: claude-agents/owner-registry.json (the toolkit repo, checked out
 *         next to this one)
 * Sync:   pnpm sync:owner-registry (copies source → src/owner-registry.generated.json,
 *         updates REGISTRY_SYNCED_AT in cc-builtins.ts)
 *
 * The registry maps every toolkit-shipped agent/skill name to its owner bucket
 * (TK = toolkit, UC = user-configured). The CC and 3P buckets are handled
 * separately by cc-builtins.ts (static allow-list) and the MCP prefix heuristic.
 *
 * Downstream consumers (Phase 3 classify-owner.ts, Phase 5 DAG queries) import
 * from "@arth/shared" and use lookupOwner() for O(1) registry resolution.
 */

import rawRegistry from "./owner-registry.generated.json" with { type: "json" };

// ─── Types ────────────────────────────────────────────────────────────────────

/** Owner bucket values: TK = toolkit, UC = user-configured, CC = Claude Code native, 3P = third-party, DC = direct conversation (naked prompting). */
export type OwnerBucket = "TK" | "UC" | "CC" | "3P" | "DC" | "?";

export interface RegistryEntry {
  /** Bare name (no namespace) as registered in portable.manifest or registry.json. */
  name: string;
  /** Primitive type: "agent" | "skill" | "tool". */
  type: string;
  /** Owner bucket from source: "TK" (portable.manifest) | "UC" (registry.json project) | "3P" (vendored third-party, e.g. skills/superpowers). */
  owner: "TK" | "UC" | "3P";
  /** Optional namespace prefix (empty string when absent). */
  namespace: string;
  /** Source file that declared this entry. */
  source: string;
}

export interface OwnerRegistry {
  registry_version: number;
  generated: string;
  source_hash: string;
  entries: RegistryEntry[];
}

// ─── Vendored artifact ────────────────────────────────────────────────────────

export const OWNER_REGISTRY = rawRegistry as OwnerRegistry;

/** The registry_version stamped on every classified fact row (for EC-8 / DA#5). */
export const REGISTRY_VERSION: number = OWNER_REGISTRY.registry_version;

// ─── Lookup map (O(1) by name) ────────────────────────────────────────────────

/**
 * Map from bare primitive name → RegistryEntry.
 *
 * Collision rule (DA#8 — explicit, not accidental):
 *   UC (source=project) always shadows TK (source=portable) when the same
 *   bare name appears in both, regardless of array order.  This mirrors the
 *   claude-agents hook behaviour where a project-local agent overrides a
 *   portable/toolkit agent of the same name.
 *
 *   Insertion logic:
 *     - A UC entry always wins over a TK entry for the same key.
 *     - A TK entry must NOT overwrite an existing UC entry.
 *     - Two entries of the same bucket type: last one wins (stable in practice
 *       because the generated JSON has unique names per bucket).
 */
const _registryMap: Map<string, RegistryEntry> = (() => {
  const map = new Map<string, RegistryEntry>();
  for (const entry of OWNER_REGISTRY.entries) {
    const existing = map.get(entry.name);
    if (existing === undefined) {
      // No conflict — insert unconditionally.
      map.set(entry.name, entry);
    } else if (entry.owner === "UC") {
      // Incoming UC always wins — project shadows portable.
      map.set(entry.name, entry);
    } else if (existing.owner === "UC") {
      // Existing is UC, incoming is TK — TK must not overwrite UC.
      // Leave the existing UC entry in place.
    } else {
      // Both same bucket (TK/TK or UC/UC) — last writer wins (same as before).
      map.set(entry.name, entry);
    }
  }
  return map;
})();

/**
 * Look up a primitive by its bare name (no namespace prefix).
 * Returns the RegistryEntry if found, or undefined when unknown.
 *
 * @param name - bare name, e.g. "planning", "frontend", "monitor-tweet"
 */
export function lookupOwnerEntry(name: string): RegistryEntry | undefined {
  return _registryMap.get(name);
}

/**
 * Returns the owner bucket for a primitive name, or undefined when unknown.
 * Does NOT fall back to CC or heuristics — callers chain isCcBuiltin() separately.
 */
export function lookupOwnerBucket(name: string): "TK" | "UC" | "3P" | undefined {
  return _registryMap.get(name)?.owner;
}

/**
 * All distinct names in the registry (for validation / staleness tests).
 */
export function registryNames(): ReadonlySet<string> {
  return new Set(_registryMap.keys());
}

/**
 * Canonicalise a raw skill identifier to the single bare name used as the
 * source of truth across ingest + every dashboard view.
 *
 * Handles the THREE historical formats that diverged and caused skill identity
 * to render differently in DAG / Story / Trace / Span:
 *   - hook-emitted bare name:        "qa"            → "qa"
 *   - slash-command derivation:      "toolkit:qa"    → "qa"
 *                                    "claude-builtin:foo" → "foo"
 *   - plugin / pack namespace:       "prime:fix"     → "fix"
 *
 * The "freeform" sentinel (naked prompting, not a skill) and empty/blank values
 * resolve to null so naked turns stay naked rather than rendering as a skill.
 *
 * Toolkit-vs-builtin classification is NOT encoded in the name — callers use
 * isToolkitSkill() (registry-backed) for that, so stripping the prefix is lossless.
 */
export function canonicalSkillName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "freeform") return null;
  // Strip a single leading namespace/derivation prefix ("ns:name" → "name").
  const bare = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1) : trimmed;
  return bare.length > 0 ? bare : null;
}

/**
 * True when the (canonicalised) name is a toolkit-owned skill per the live
 * owner registry. Replaces the hardcoded TOOLKIT_SKILLS set so membership stays
 * in sync with the registry rather than drifting against a literal list.
 */
export function isToolkitSkill(name: string | null | undefined): boolean {
  const bare = canonicalSkillName(name);
  if (!bare) return false;
  return lookupOwnerBucket(bare) === "TK";
}

/**
 * True when a name is a MODEL identifier (e.g. "claude-opus-4-8",
 * "claude-sonnet-4-6", "gpt-4o", "gemini-..."), not a skill. The JSONL watcher
 * names each assistant-turn span after the model, which can leak into
 * spans.skill_name; this guard keeps a model from ever rendering as a skill unit
 * or a cost-by-skill row. Single source of truth so DAG, cost views, and the
 * engine synthesis fix all agree.
 */
export function isModelName(name: string | null | undefined): boolean {
  if (!name) return false;
  return /^(claude-(opus|sonnet|haiku|fable)|gpt-|o\d|gemini|grok|llama|mistral)\b/i.test(name.trim());
}

/**
 * Namespace prefixes that are Claude-derivation markers, NOT third-party plugins.
 * (`canonicalSkillName` produces these for slash-command spans.) A skill carrying
 * one of these prefixes is a toolkit/builtin derivation, never third-party.
 */
const DERIVATION_PREFIXES = new Set(["toolkit", "claude-builtin", "freeform"]);

/**
 * True when a RAW (namespace-preserving) skill/agent identifier denotes an
 * installed THIRD-PARTY marketplace plugin (e.g. "gstack:deploy").
 *
 * Mirrors the engine's Tier-3.4 rule (classify-owner.ts) so DAG / Story / Trace
 * classify third-party the SAME way the cost pipeline does — and, critically,
 * WITHOUT depending on turn_cost_facts being populated. Two signals:
 *   1. A name whose bare form is registered with owner bucket "3P" (vendored
 *      third-party, e.g. skills/superpowers) — caught even without a namespace.
 *   2. A name with an explicit foreign plugin namespace ("ns:name", ns not a
 *      derivation prefix) that resolves to NEITHER the toolkit (TK) nor a
 *      user-configured primitive (UC).
 *
 * NOTE: pass the RAW name (e.g. spans.attributes['skill.name']), not the bare
 * spans.skill_name column — canonicalisation strips the namespace this needs.
 * Bare unqualified unknown names are NOT third-party (could be an unregistered
 * toolkit skill or a typo) — only explicit evidence counts.
 */
export function isThirdPartySkill(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "freeform") return false;
  const bare = canonicalSkillName(trimmed);
  if (!bare) return false;
  // Signal 1: explicitly registered as vendored third-party.
  if (lookupOwnerBucket(bare) === "3P") return true;
  // Signal 2: explicit foreign plugin namespace.
  if (!trimmed.includes(":")) return false;
  const ns = trimmed.slice(0, trimmed.indexOf(":"));
  if (DERIVATION_PREFIXES.has(ns)) return false;
  const bucket = lookupOwnerBucket(bare);
  return bucket !== "TK" && bucket !== "UC";
}
