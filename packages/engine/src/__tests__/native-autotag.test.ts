/**
 * Unit tests for native-autotag.ts — deriving an `arth.experiment` label for
 * native-OTEL traces that bypass the session-watcher.
 *
 * Covers:
 *   - derives auto-baseline-nobranch-<prompt>-<unix> from user.prompt_full
 *   - earliest span's prompt wins (ordering by start_ns)
 *   - falls back through teaser/content keys
 *   - "untitled" slug when no prompt attribute is present
 *
 * The enabled/disabled gate lives in persist.ts (isNativeAutoTagEnabled), not
 * here — this helper always derives.
 */

import { describe, it, expect } from "vitest";
import { deriveNativeExperimentTag, type AutoTagSpan } from "../ingestion/native-autotag.js";

const STARTED = new Date("2026-06-29T21:32:51.586Z");
const UNIX = Math.floor(STARTED.getTime() / 1000); // 1782768771

describe("deriveNativeExperimentTag", () => {
  it("derives auto-baseline-nobranch-<prompt>-<unix> from user.prompt_full", () => {
    const spans: AutoTagSpan[] = [
      { startNs: 1n, attributes: { "user.prompt_full": "fix the failing login test" } },
    ];
    const tag = deriveNativeExperimentTag(spans, STARTED);
    expect(tag).toBe(`auto-baseline-nobranch-fix-the-failing-login-test-${UNIX}`);
  });

  it("uses the EARLIEST span's prompt (orders by start_ns)", () => {
    const spans: AutoTagSpan[] = [
      { startNs: 50n, attributes: { "user.prompt_full": "second prompt" } },
      { startNs: 10n, attributes: { "user.prompt_full": "first prompt" } },
    ];
    const tag = deriveNativeExperimentTag(spans, STARTED);
    expect(tag).toBe(`auto-baseline-nobranch-first-prompt-${UNIX}`);
  });

  it("falls back to user.prompt_teaser / content when prompt_full is absent", () => {
    const spans: AutoTagSpan[] = [
      { startNs: 1n, attributes: { "user.prompt_teaser": "teaser text" } },
    ];
    const tag = deriveNativeExperimentTag(spans, STARTED);
    expect(tag).toBe(`auto-baseline-nobranch-teaser-text-${UNIX}`);
  });

  it("slugs to 'untitled' when no prompt attribute exists", () => {
    const spans: AutoTagSpan[] = [
      { startNs: 1n, attributes: { "tool.name": "Bash" } },
    ];
    const tag = deriveNativeExperimentTag(spans, STARTED);
    expect(tag).toBe(`auto-baseline-nobranch-untitled-${UNIX}`);
  });

  it("ignores spans with null start_ns when ordering", () => {
    const spans: AutoTagSpan[] = [
      { startNs: null, attributes: { "user.prompt_full": "no-timestamp prompt" } },
      { startNs: 5n, attributes: { "user.prompt_full": "real first prompt" } },
    ];
    const tag = deriveNativeExperimentTag(spans, STARTED);
    expect(tag).toBe(`auto-baseline-nobranch-real-first-prompt-${UNIX}`);
  });
});
