/**
 * formatCost — canonical money formatter for the Arth dashboard.
 *
 * Rules:
 *  ≥ $1.00          → "$4,477.72"   (2dp, thousands separator)
 *  $0.10–$0.9999    → "$0.15"       (2dp)
 *  $0.01–$0.0999    → "$0.014"      (3dp)
 *  > $0 and < $0.01 → "<$0.01"
 *  exactly $0       → "$0.00"
 *  null / undefined → "$0.00"
 *
 * Callers that want "—" for null/undefined should guard before calling:
 *   value != null ? formatCost(value) : "—"
 */
export function formatCost(value: number | null | undefined): string {
  if (value == null || isNaN(value)) return "$0.00";
  if (value === 0) return "$0.00";
  if (value < 0.01) return "<$0.01";
  if (value < 1) return `$${value.toFixed(value < 0.1 ? 3 : 2)}`;
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
