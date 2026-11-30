/**
 * knowledge-freshness — pure helper for Knowledge lens freshness badges.
 *
 * Converts an ISO-8601 timestamp into a human-readable relative label
 * and a boolean that flags whether the data is stale (> 14 days old).
 *
 * Extracted as a standalone module so it can be tested in isolation
 * without importing the Next.js page.
 */

export const STALE_THRESHOLD_DAYS = 14;

export interface FreshnessResult {
  /** Human-readable relative label, e.g. "3 days ago" or "Never calibrated". */
  label: string;
  /** True when the data is older than STALE_THRESHOLD_DAYS days (or absent). */
  stale: boolean;
}

/** Returns freshness info for a project's last-calibrated timestamp. */
export function freshnessOf(isoDate: string | null): FreshnessResult {
  if (!isoDate) return { label: "Never calibrated", stale: true };

  const diffMs = Date.now() - new Date(isoDate).getTime();
  if (diffMs < 0) return { label: "Just now", stale: false }; // future timestamp guard
  const diffDays = Math.floor(diffMs / 86_400_000);
  const stale = diffDays > STALE_THRESHOLD_DAYS;

  if (diffDays === 0) return { label: "Today", stale };
  if (diffDays === 1) return { label: "1 day ago", stale };
  if (diffDays < 7) return { label: `${diffDays} days ago`, stale };
  if (diffDays < 30) return { label: `${Math.floor(diffDays / 7)}w ago`, stale };
  if (diffDays < 365) return { label: `${Math.floor(diffDays / 30)}mo ago`, stale };
  return { label: `${Math.floor(diffDays / 365)}y ago`, stale };
}
