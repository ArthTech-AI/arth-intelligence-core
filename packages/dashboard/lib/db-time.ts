/**
 * db-time.ts — normalize Postgres `timestamp without time zone` strings.
 *
 * The engine stores UTC wall-clock in tz-naive columns, and raw `db.execute`
 * queries return them as strings with no timezone marker ("2026-07-25
 * 15:07:25.039"). `new Date(naive)` interprets such strings in the RUNTIME's
 * local timezone, so any server not running in UTC (e.g. `pnpm dev` on a
 * laptop) silently shifts every timestamp it serializes. Interpreting naive
 * DB strings as UTC here makes serialization independent of server tz, and
 * lets client formatters render genuinely local times.
 */

/** Timezone suffix: trailing Z, or ±hh / ±hh:mm / ±hhmm offset. */
const HAS_TZ = /(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/;
/** Bare ±hh offset (Postgres emits e.g. "+00") — V8's strict ISO parser rejects it. */
const BARE_HOUR_OFFSET = /([+-]\d{2})$/;

/**
 * Parse a Postgres timestamp string as UTC and return a canonical ISO-8601
 * string (with Z). Strings that already carry timezone info keep their
 * meaning (bare "±hh" offsets are expanded to "±hh:00" for the ISO parser).
 * Returns null for null/empty/unparseable.
 */
export function utcIso(ts: string | null | undefined): string | null {
  if (!ts) return null;
  const s = ts.trim();
  if (!s) return null;
  const candidate = HAS_TZ.test(s)
    ? s.replace(" ", "T").replace(BARE_HOUR_OFFSET, "$1:00")
    : `${s.replace(" ", "T")}Z`;
  const d = new Date(candidate);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
