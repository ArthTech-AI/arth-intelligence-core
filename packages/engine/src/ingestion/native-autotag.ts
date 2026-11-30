/**
 * native-autotag — derive an `arth.experiment` label for NATIVE-OTEL traces.
 *
 * Background: the session-watcher stamps an auto-experiment tag while it replays
 * a session's JSONL (see `buildAutoExperimentTag` in jsonl-mapper). But sessions
 * that export native OTEL directly bypass the watcher entirely, so they never
 * receive that tag — which is why `/experiments` went empty once native OTEL
 * became the default. This module closes that gap by deriving the same tag from
 * the native spans at finalize time.
 *
 * Native spans carry no git branch, so branch is "nobranch"; the first user
 * prompt is read from `user.prompt_full` (with teaser/content fallbacks).
 *
 * This module is PURE derivation. Whether to apply the tag at all is gated by
 * the `native_autotag_enabled` app setting (OFF by default, toggled from the
 * dashboard) — see `isNativeAutoTagEnabled` and the persist.ts finalizer.
 */

import {
  buildAutoExperimentTag,
  type DerivedContext,
} from "../session-watcher/jsonl-mapper.js";

/** Span fields we need to derive a tag (subset of SpanRow). */
export interface AutoTagSpan {
  startNs?: bigint | null;
  attributes?: Record<string, unknown> | null;
}

/** Attribute keys that may hold the first user prompt, in priority order. */
const PROMPT_KEYS = [
  "user.prompt_full",
  "user.prompt_teaser",
  "message.content",
  "content",
  "prompt",
] as const;

/**
 * Derive an auto-experiment tag (`auto-baseline-nobranch-<prompt>-<unix>`) for a
 * native trace. Always derives — the caller is responsible for the enabled gate
 * (`isNativeAutoTagEnabled`).
 *
 * @param allSpans  every span belonging to the trace
 * @param startedAt the trace's start time (used for the tag's unix suffix)
 */
export function deriveNativeExperimentTag(
  allSpans: AutoTagSpan[],
  startedAt: Date | null,
): string | null {
  // Walk spans oldest-first so the FIRST prompt wins (matches the watcher,
  // which derives from the first `user` JSONL entry).
  const ordered = allSpans
    .filter((s) => s.startNs != null)
    .sort((a, b) => {
      const an = a.startNs as bigint;
      const bn = b.startNs as bigint;
      return an < bn ? -1 : an > bn ? 1 : 0;
    });

  let firstPromptText: string | null = null;
  for (const s of ordered) {
    const attrs = (s.attributes ?? {}) as Record<string, unknown>;
    for (const key of PROMPT_KEYS) {
      const v = attrs[key];
      if (typeof v === "string" && v.trim().length > 0) {
        firstPromptText = v;
        break;
      }
    }
    if (firstPromptText) break;
  }

  const ctx: DerivedContext = {
    projectCwd: null,
    projectName: null,
    gitBranch: null, // native spans carry no branch → "nobranch"
    firstPromptText,
    firstTimestamp: startedAt ? startedAt.toISOString() : null,
  };

  return buildAutoExperimentTag(ctx, "baseline");
}
