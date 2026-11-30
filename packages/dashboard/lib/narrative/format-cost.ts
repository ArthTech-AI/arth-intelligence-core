/**
 * Client-safe cost formatter for the narrative layer.
 *
 * Lives here (not in queries-traces) so client components can import it
 * without dragging in the postgres driver. Identical formatting rules to
 * queries-traces.formatCost — keep in sync if the canonical version changes.
 *
 * NOTE on zero: `costUsd === 0` is a valid value (e.g., session was all cache
 * hits). This function intentionally returns "$0.00" for zero, NOT "—".
 * Callers that want "—" for null/undefined should pass null explicitly and
 * receive "—" from the null guard.
 */
export function formatCost(costUsd: number | null | undefined): string {
  if (costUsd == null) return "—";
  if (costUsd === 0) return "$0.00";
  if (costUsd < 0.01) return "<$0.01";
  return `$${costUsd.toFixed(2)}`;
}
