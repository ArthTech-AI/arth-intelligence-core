/**
 * Date computation helpers shared across queries and API routes.
 */

/** Returns a Date exactly 7 days before now. */
export function sevenDaysAgo(): Date {
  return new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
}

/** Returns the ISO string for midnight (00:00:00.000) of today in local time. */
export function todayMidnightIso(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}
