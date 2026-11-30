/**
 * Engine-side trace outcome classifier.
 *
 * Determines the top-level outcome of a completed trace from its spans:
 *   - completed  — trace ended via a Stop/session.end span with no fatal terminal error
 *   - errored    — trace ended via Stop/session.end AND the terminal span itself
 *                  has status=ERROR, indicating an unrecovered top-level failure
 *   - abandoned  — trace ended without a Stop/session.end span (user closed Claude
 *                  Code mid-flight) — caller is responsible for the stale threshold
 *
 * errorCount counts ALL inner spans whose _status_code === "ERROR", regardless of
 * outcome. A `completed` trace can have many inner errors (recovered tool failures).
 * Only the TOP-LEVEL terminal signal determines outcome.
 */

import { isObserveOnly } from "../ingestion/observation.js";
import type { SpanRow } from "../state/schema.js";

export type TraceOutcome = "completed" | "errored" | "abandoned";

export interface TraceOutcomeResult {
  outcome: TraceOutcome | null;
  errorCount: number;
}

// Names / eventTypes that signal a clean session stop.
// Exported so callers (server.ts, ingestion) share one source of truth.
export const STOP_NAMES = new Set(["session.end", "session.response", "Stop"]);

export function isTerminalSpan(span: Partial<SpanRow>): boolean {
  if (isObserveOnly(span.attributes)) return false;
  if (!span.name) return false;
  if (STOP_NAMES.has(span.name)) return true;
  if (span.eventType && STOP_NAMES.has(span.eventType)) return true;
  // Hook-emitted stop events often have names like "session.end"
  return false;
}

function hasTerminalError(span: Partial<SpanRow>): boolean {
  const attrs = span.attributes as Record<string, unknown> | null | undefined;
  return attrs?.["_status_code"] === "ERROR";
}

/**
 * Classify a trace's outcome from its full span list.
 *
 * @param spans - All spans for the trace (any order). Partial<SpanRow> accepted
 *                so callers can pass un-persisted spans directly from NormalizeResult.
 * @returns { outcome, errorCount }
 */
export function classifyTraceOutcome(spans: Partial<SpanRow>[]): TraceOutcomeResult {
  if (spans.length > 0 && spans.every((span) => isObserveOnly(span.attributes))) {
    return { outcome: null, errorCount: 0 };
  }
  // Count all inner spans that have _status_code=ERROR
  let errorCount = 0;
  let terminalSpan: Partial<SpanRow> | undefined;

  for (const span of spans) {
    if (isObserveOnly(span.attributes)) continue;
    const attrs = span.attributes as Record<string, unknown> | null | undefined;
    if (attrs?.["_status_code"] === "ERROR") {
      errorCount++;
    }
    if (isTerminalSpan(span)) {
      // If there are multiple terminal spans (e.g., re-delivered), take the latest.
      if (
        !terminalSpan ||
        (span.endNs != null &&
          terminalSpan.endNs != null &&
          span.endNs > terminalSpan.endNs)
      ) {
        terminalSpan = span;
      }
    }
  }

  if (!terminalSpan) {
    // No Stop span arrived — trace was abandoned mid-flight.
    return { outcome: "abandoned", errorCount };
  }

  // Terminal span present — check if IT is errored (top-level failure).
  if (hasTerminalError(terminalSpan)) {
    return { outcome: "errored", errorCount };
  }

  return { outcome: "completed", errorCount };
}
