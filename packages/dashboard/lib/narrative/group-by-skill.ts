/**
 * Group spans by skill.name attribute (single-level).
 * Groups are sorted chronologically by their earliest startNs.
 * Spans with no skill.name fall into a null bucket ("Unstructured").
 */

import type { SpanRow } from "@/lib/traces-schema";
import { getSpanCategory } from "@/lib/span-colors";
import { canonicalSkillName } from "@arth/shared";

export interface SkillGroup {
  skillName: string | null;       // null → "Unstructured" bucket
  spans: SpanRow[];
  startNs: bigint;
  endNs: bigint;
  durationMs: number;
  agentNames: Set<string>;
  toolCallCount: number;
  failureCount: number;
}

function buildGroupStats(skillName: string | null, groupSpans: SpanRow[]): SkillGroup {
  let startNs = BigInt(Number.MAX_SAFE_INTEGER) * BigInt(1_000_000);
  let endNs = 0n;

  const agentNames = new Set<string>();
  let toolCallCount = 0;
  let failureCount = 0;

  for (const s of groupSpans) {
    if (s.startNs != null && s.startNs < startNs) startNs = s.startNs;
    if (s.endNs != null && s.endNs > endNs) endNs = s.endNs;
    if (s.agentName) agentNames.add(s.agentName);

    const cat = getSpanCategory(s.name, s.attributes as Record<string, unknown> | null);
    if (cat === "tool") toolCallCount++;
    if (cat === "tool-err") {
      toolCallCount++;
      failureCount++;
    }
    // permission denials count as failures too
    if (s.name.includes("permission.denied")) failureCount++;
  }

  // Fall back startNs if no spans had valid timestamps
  if (startNs === BigInt(Number.MAX_SAFE_INTEGER) * BigInt(1_000_000)) {
    startNs = 0n;
  }

  const durationMs = endNs > startNs
    ? Number(endNs - startNs) / 1_000_000
    : 0;

  return {
    skillName,
    spans: groupSpans,
    startNs,
    endNs,
    durationMs,
    agentNames,
    toolCallCount,
    failureCount,
  };
}

/**
 * Single linear pass over spans.
 * Groups by attributes['skill.name'], preserving insertion order.
 * Sorted chronologically by startNs after grouping.
 *
 * O(n) grouping + O(k log k) sort where k = number of distinct skills.
 */
export function groupBySkill(spans: SpanRow[]): SkillGroup[] {
  const buckets = new Map<string | null, SpanRow[]>();

  for (const s of spans) {
    const attrs = s.attributes as Record<string, unknown> | null;
    // Single source of truth: the spans.skill_name column (populated by ingest +
    // orphan inheritance). Fall back to the raw attribute for rows ingested
    // before the column was backfilled so Story never regresses pre-migration.
    const skill =
      canonicalSkillName(s.skillName) ??
      canonicalSkillName((attrs?.["skill.name"] as string | undefined) ?? null);
    if (!buckets.has(skill)) buckets.set(skill, []);
    buckets.get(skill)!.push(s);
  }

  return [...buckets.entries()]
    .map(([skill, groupSpans]) => buildGroupStats(skill, groupSpans))
    .sort((a, b) => {
      if (a.startNs < b.startNs) return -1;
      if (a.startNs > b.startNs) return 1;
      return 0;
    });
}
