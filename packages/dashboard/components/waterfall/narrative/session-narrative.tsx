"use client";

/**
 * SessionNarrative — orchestrator component.
 *
 * Feature-flag check (useNarrativeFlag):
 *   OFF → returns <SpanWaterfall> directly (byte-identical fallback, no wrapping)
 *   ON  → renders the full narrative layer above the skill-grouped waterfall
 *
 * Pipeline (memoized on spans ref):
 *   spans → groupBySkill → groups
 *   spans → classifyOutcome → outcome
 *   spans + traceDurationMs → computeMetrics → metrics
 *   spans + groups + outcome + metrics → buildNarrative → narrative
 *
 * Props: spans, traceDurationMs, traceStartNs, isLive (optional)
 */

import { useEffect, useMemo, useState } from "react";
import type { SpanRow, Outcome, LifecycleState } from "@/lib/traces-schema";
import { useNarrativeFlag } from "@/lib/feature-flags";
import { groupBySkill } from "@/lib/narrative/group-by-skill";
import { classifyOutcome } from "@/lib/narrative/classify-outcome";
import { computeMetrics } from "@/lib/narrative/compute-metrics";
import { buildNarrative } from "@/lib/narrative/build-narrative";
import { SpanWaterfall } from "@/components/waterfall/span-waterfall";
import { NarrativeSummary } from "./narrative-summary";
import { MetricsRow } from "./metrics-row";
import { NarrativeOutcomeBadge } from "./narrative-outcome-badge";
import { SkillBlock } from "./skill-block";

interface SessionNarrativeProps {
  spans: SpanRow[];
  traceDurationMs: number;
  traceStartNs: bigint;
  isLive?: boolean;
  /** Actual cost in USD threaded from page-level getTraceCost() fetch.
   *  Forwarded as-is to <MetricsRow>. undefined = not yet available. */
  costUsd?: number | null;
  /** DB outcome (completed | errored | abandoned | null). Threaded from server. */
  dbOutcome?: Outcome;
  /** Query-time lifecycle state — undefined when outcome is set. */
  lifecycleState?: LifecycleState;
}

export function SessionNarrative({
  spans,
  traceDurationMs,
  traceStartNs,
  costUsd,
  dbOutcome,
  lifecycleState,
}: SessionNarrativeProps) {
  // Feature flag — when OFF, return SpanWaterfall directly (no wrapper)
  const narrativeEnabled = useNarrativeFlag();

  // Tick the clock for the live-window check inside classifyOutcome. Without
  // this, a live session whose parent passes a stable spans ref would freeze
  // the "running" badge at memo-creation time and never flip to "red"/"green"
  // when the 60s window elapses. Tick every 30s — comfortably under the 60s
  // window so we'll observe the transition. Only tick while the session is
  // still considered live; completed sessions get a single classification.
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Memoize pipeline outputs on spans reference
  const groups = useMemo(() => groupBySkill(spans), [spans]);
  const outcome = useMemo(() => classifyOutcome(spans, nowMs), [spans, nowMs]);

  useEffect(() => {
    if (outcome.outcome !== "running") return;
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [outcome.outcome]);
  const metrics = useMemo(
    () => computeMetrics(spans, traceDurationMs),
    [spans, traceDurationMs],
  );
  const narrative = useMemo(
    () => buildNarrative(spans, groups, outcome, metrics),
    [spans, groups, outcome, metrics],
  );

  if (!narrativeEnabled) {
    return (
      <SpanWaterfall
        spans={spans}
        traceDurationMs={traceDurationMs}
        traceStartNs={traceStartNs}
      />
    );
  }

  const hasSkills = groups.some((g) => g.skillName !== null);
  // Collapse by default when the session has more than 3 skill blocks. Most
  // toolkit workflows are planning → implement → qa → pr (4 skills); leaving
  // them all expanded mounts 4+ <SpanWaterfall> instances eagerly, which can
  // exceed the perf budget on long sessions. With 1-3 blocks we keep them
  // expanded so the user sees structure immediately.
  const defaultCollapsed = groups.length > 3;

  return (
    <div className="space-y-4" data-testid="session-narrative">
      {/* Header row: outcome badge + metrics */}
      {spans.length > 0 && (
        <div className="flex flex-wrap items-start gap-4">
          <NarrativeOutcomeBadge
            outcome={dbOutcome ?? null}
            lifecycleState={lifecycleState}
          />
          <MetricsRow metrics={metrics} costUsd={costUsd} />
        </div>
      )}

      {/* Narrative summary */}
      {spans.length > 0 && (
        <NarrativeSummary narrative={narrative} />
      )}

      {/* Skill blocks (skill sessions only) */}
      {hasSkills && spans.length > 0 ? (
        <div className="space-y-2" data-testid="skill-blocks">
          {groups.map((group, i) => (
            <SkillBlock
              key={group.skillName ?? "__unstructured__"}
              group={group}
              defaultCollapsed={defaultCollapsed}
              traceStartNs={traceStartNs}
              traceDurationMs={traceDurationMs}
              index={i}
            />
          ))}
        </div>
      ) : (
        /* Raw / no-skill fallback — render existing SpanWaterfall unchanged */
        <SpanWaterfall
          spans={spans}
          traceDurationMs={traceDurationMs}
          traceStartNs={traceStartNs}
        />
      )}
    </div>
  );
}
