/**
 * Deterministic outcome classification from spans.
 * 4 states: green | yellow | red | running
 *
 * Rules:
 *   - running: no session.end AND last endNs within 60s of nowMs
 *   - green: zero failures (tool-err + permission.denied)
 *   - yellow: session.end present AND at least one failure
 *   - red: failures present, no session.end (crashed or stale)
 *
 * Does NOT require session.end as a gate — treats it as a positive signal.
 */

import type { SpanRow } from "@/lib/traces-schema";
import { getSpanCategory } from "@/lib/span-colors";

export type Outcome = "green" | "yellow" | "red" | "running";

export interface OutcomeResult {
  outcome: Outcome;
  reason: string;
}

export function classifyOutcome(spans: SpanRow[], nowMs = Date.now()): OutcomeResult {
  if (spans.length === 0) return { outcome: "red", reason: "no spans" };

  const attrs = (s: SpanRow) => s.attributes as Record<string, unknown> | null;

  // Count failures and permission denials per span, never double-counting:
  // a span named "tool.bash.permission.denied" matches both the tool-err
  // category AND the permission.denied name pattern, so attribute it to
  // tool-err only.
  let failures = 0;
  let permDenied = 0;
  for (const s of spans) {
    if (getSpanCategory(s.name, attrs(s)) === "tool-err") {
      failures++;
    } else if (s.name.includes("permission.denied")) {
      permDenied++;
    }
  }

  const sessionEnd = spans.find(
    (s) => s.eventType === "session.end" || s.name === "session.end",
  );

  // Running: no session.end AND last span ended within 60s
  const maxEndNs = spans.reduce<bigint>(
    (m, s) => (s.endNs != null && s.endNs > m ? s.endNs : m),
    0n,
  );
  const lastMs = maxEndNs > 0n ? Number(maxEndNs / 1_000_000n) : 0;
  const isLive = !sessionEnd && lastMs > 0 && nowMs - lastMs < 60_000;

  if (isLive) return { outcome: "running", reason: "session in progress" };

  const totalFailures = failures + permDenied;
  if (totalFailures === 0) return { outcome: "green", reason: "clean run" };

  if (sessionEnd) {
    return {
      outcome: "yellow",
      reason: `${failures} tool failure${failures !== 1 ? "s" : ""}, ${permDenied} permission denial${permDenied !== 1 ? "s" : ""}`,
    };
  }

  return {
    outcome: "red",
    reason: "session crashed or stale with failures",
  };
}
