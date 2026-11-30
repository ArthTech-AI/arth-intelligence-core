/**
 * Template-based narrative builder. NO LLM, NO fetch.
 *
 * Produces up to 3 sentences:
 *   1. User prompt (omitted if no prompt data)
 *   2. Skills ran + agents + tools (omitted if no skill.name found)
 *   3. Duration + outcome (always present)
 *
 * Every slot runs through the sanitizer. null slot → sentence omitted.
 * Narrative is pure deterministic — safe to call anywhere, no side effects.
 */

import type { SpanRow } from "@/lib/traces-schema";
import type { SkillGroup } from "./group-by-skill";
import type { OutcomeResult } from "./classify-outcome";
import type { SessionMetrics } from "./compute-metrics";
import { sanitizeString, truncate } from "./sanitize";

export interface NarrativeText {
  sentences: string[];      // 1-3 sentences, each non-empty
  isRawSession: boolean;    // true if no span had skill.name
  isLive: boolean;          // true if outcome === 'running'
}

export function buildNarrative(
  spans: SpanRow[],
  groups: SkillGroup[],
  outcome: OutcomeResult,
  metrics: SessionMetrics,
): NarrativeText {
  const sentences: string[] = [];
  const isLive = outcome.outcome === "running";
  const hasSkills = groups.some((g) => g.skillName !== null);

  if (spans.length === 0) {
    return {
      sentences: ["No spans recorded for this session."],
      isRawSession: true,
      isLive: false,
    };
  }

  // Raw session fallback (EC-1)
  if (!hasSkills) {
    const dur = sanitizeString(metrics.duration);
    const parts: string[] = ["Raw session"];
    if (Number.isFinite(spans.length) && spans.length > 0) {
      parts.push(`${spans.length} span${spans.length !== 1 ? "s" : ""}`);
    }
    if (Number.isFinite(metrics.toolCallCount) && metrics.toolCallCount > 0) {
      parts.push(`${metrics.toolCallCount} tool call${metrics.toolCallCount !== 1 ? "s" : ""}`);
    }
    if (dur && dur !== "—") parts.push(`duration ${dur}`);
    const mainSentence = parts.join(" — ") + ". No toolkit skill detected.";
    sentences.push(mainSentence);
    if (isLive) sentences.push("(Session in progress, summary may be incomplete.)");
    return {
      sentences,
      isRawSession: true,
      isLive,
    };
  }

  // Sentence 1: user prompt (optional)
  const firstSpanWithPrompt = spans.find((s) => {
    const a = s.attributes as Record<string, unknown> | null;
    return a?.["user.prompt_teaser"] || a?.["user.prompt_full"];
  });
  if (firstSpanWithPrompt) {
    const attrs = firstSpanWithPrompt.attributes as Record<string, unknown>;
    const teaser = truncate(attrs["user.prompt_teaser"], 80)
      ?? truncate(attrs["user.prompt_full"], 80);
    if (teaser) {
      sentences.push(`User asked: "${teaser}"`);
    }
  }

  // Sentence 2: skills + agents + tools (optional, requires hasSkills)
  const skillNames = groups
    .map((g) => sanitizeString(g.skillName))
    .filter((n): n is string => n !== null);

  if (skillNames.length > 0) {
    const skillList = skillNames.join(" → ");
    let s2 = skillList;
    const parts: string[] = [];
    if (Number.isFinite(metrics.agentCount) && metrics.agentCount > 0) {
      parts.push(`${metrics.agentCount} agent${metrics.agentCount !== 1 ? "s" : ""}`);
    }
    if (Number.isFinite(metrics.toolCallCount) && metrics.toolCallCount > 0) {
      parts.push(`${metrics.toolCallCount} tool call${metrics.toolCallCount !== 1 ? "s" : ""}`);
    }
    if (parts.length > 0) {
      s2 += ` ran ${parts.join(", ")}.`;
    } else {
      s2 += " ran.";
    }
    sentences.push(s2);
  }

  // Sentence 3: duration + outcome (always present)
  const dur = sanitizeString(metrics.duration);
  const reason = sanitizeString(outcome.reason);
  const parts3: string[] = [];
  if (dur && dur !== "—") parts3.push(`Completed in ${dur}`);
  if (reason) parts3.push(reason);

  if (parts3.length > 0) {
    sentences.push(parts3.join(" — ") + ".");
  } else {
    sentences.push("Session complete.");
  }

  if (isLive) {
    sentences.push("(Session in progress, summary may be incomplete.)");
  }

  return {
    sentences,
    isRawSession: false,
    isLive,
  };
}
