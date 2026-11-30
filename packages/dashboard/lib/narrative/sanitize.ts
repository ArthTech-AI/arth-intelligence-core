/**
 * Defensive sanitizer for narrative template slots.
 * Every template slot runs through sanitizeString / sanitizeNumber.
 * Returns null on bad input so the enclosing sentence is omitted.
 * Never lets undefined, NaN, or [object Object] reach the rendered DOM.
 */

/**
 * Coerce an unknown value to a string, returning null if the result
 * would be meaningless (undefined, null, empty, [object Object], NaN, etc.).
 */
export function sanitizeString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return null;
  if (typeof value === "number") {
    if (!isFinite(value)) return null;
    return String(value);
  }
  if (typeof value === "boolean") return String(value);
  const str = String(value).trim();
  if (str === "" || str === "undefined" || str === "null" || str === "NaN") return null;
  if (str === "[object Object]") return null;
  return str;
}

/**
 * Coerce an unknown value to a finite number, returning null on bad input.
 * Treats empty strings, "unknown", NaN, and Infinity as null.
 *
 * ⚠️ CALLER WARNING — never gate rendering on truthiness of the result.
 * `sanitizeNumber(0)` returns `0`, which is falsy, but `0` is a legitimate
 * numeric value (zero failures, zero tool calls, etc.). For "should I render
 * this?" checks, use an explicit comparison:
 *   const n = sanitizeNumber(metrics.failureCount);
 *   if (n !== null && n > 0) { ...render... }   // ✓ correct
 *   if (n) { ...render... }                     // ✗ silently drops zero
 *
 * Or use `Number.isFinite(value) && value > 0` directly when you have a
 * pre-typed number — avoids the round-trip.
 */
export function sanitizeNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return null;
  const n = Number(value);
  if (!isFinite(n)) return null;
  return n;
}

/**
 * Truncate a string to maxLen characters, appending '…' if truncated.
 * Returns null if the input sanitizes to null.
 */
export function truncate(value: unknown, maxLen: number): string | null {
  const s = sanitizeString(value);
  if (s === null) return null;
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "…";
}
