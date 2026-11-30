/**
 * Helpers for trace_ids_csv — the comma-separated trace-id column in session_segments.
 */

/** Parse trace_ids_csv into a trimmed, non-empty array. Returns [] for null/undefined/blank. */
export function parseTraceIdsCsv(csv: string | null | undefined): string[] {
  if (!csv) return [];
  return csv.split(",").map((s) => s.trim()).filter(Boolean);
}
