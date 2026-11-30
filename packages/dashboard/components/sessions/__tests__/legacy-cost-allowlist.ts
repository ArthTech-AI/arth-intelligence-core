/**
 * Allowlist for the second legacy-cost guard (session-cost-consistency.test.tsx):
 * places that build a "$"-producing string WITHOUT going through a named
 * formatter call. Every entry needs a reason; the test fails on an entry that
 * no longer matches anything (stale) or has no reason.
 *
 * `file` is a path suffix under packages/dashboard. `contains` (optional) narrows
 * the entry to lines containing that text.
 */
export interface AllowEntry {
  file: string;
  contains?: string;
  reason: string;
  /** The file only exists when the team overlay (.ee/) is applied; not stale-checked in core. */
  teamOnly?: boolean;
}

const NOT_SESSION = "Not on the session page (SC-5 scope is the session page); reported, not changed.";
const FORMATTER_DEF = "Formatter definition; every call on the session page is wrapped (first guard).";

export const LEGACY_COST_ALLOWLIST: AllowEntry[] = [
  // Run Explorer's own list-price formatting (the headline figure, labelled "list-price estimate").
  { file: "components/run-explorer/cost-value.tsx", reason: "Explorer list-price formatter (headline figure, not a legacy rate)" },
  { file: "components/run-explorer/legacy-cost.tsx", contains: "includes(", reason: "The labelling helper itself tests for a dollar sign" },

  // Formatter definitions on the session path.
  { file: "components/sessions/skill-cost-breakdown.tsx", contains: 'return "$0.00"', reason: FORMATTER_DEF },
  { file: "components/sessions/session-dag-panel.tsx", reason: `${FORMATTER_DEF} The header call is <LegacyCost variant="full">.` },
  { file: "components/sessions/agent-node.tsx", reason: FORMATTER_DEF },
  { file: "lib/format-currency.ts", reason: FORMATTER_DEF },
  { file: "lib/narrative/format-cost.ts", reason: FORMATTER_DEF },
  { file: "lib/queries-traces.ts", reason: FORMATTER_DEF },
  { file: "lib/sessions-shared.ts", reason: FORMATTER_DEF },

  // Server-built strings that DO reach the session page: proven labelled by mounted tests.
  { file: "lib/agent-dag/insights.ts", reason: "Insight text is rendered by InsightsStrip through <LegacyIfCost> (mounted test in session-cost-consistency.test.tsx)" },
  { file: "lib/explain-session.ts", reason: "Prompt input for the LLM; the returned text is rendered through <LegacyIfCost> in ExplainSessionButton (mounted test)" },

  // Not dollar amounts.
  { file: "lib/cloud-model.ts", reason: '"$" is a price-tier glyph, not an amount', teamOnly: true },
  { file: "lib/db-time.ts", reason: 'Regex replacement token "$1", not currency' },

  // Out of scope: other dashboards (listed in the Phase 6 report).
  { file: "components/dashboard/velocity-hero.tsx", reason: NOT_SESSION },
  { file: "components/dashboard/today-summary.tsx", reason: NOT_SESSION },
  { file: "components/run-recap.tsx", reason: NOT_SESSION, teamOnly: true },
  { file: "components/hub/project-card.tsx", reason: NOT_SESSION },
  { file: "components/hub/global-stats.tsx", reason: NOT_SESSION },
  { file: "components/orchestrator/session-row.tsx", reason: NOT_SESSION },
  { file: "app/evaluations/page.tsx", reason: NOT_SESSION },
];
