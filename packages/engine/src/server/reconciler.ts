/**
 * Reconciliation worker — periodically closes orphaned open segments that
 * exceed the configured idle threshold.
 */

import { sql } from "drizzle-orm";
import { getDb } from "./utils.js";

// ─── Reconciliation worker ────────────────────────────────────────────────────

let reconciliationInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Validate ARTH_IDLE_THRESHOLD_MS at startup. Fail-fast on NaN / non-positive
 * so the reconciliation worker never silently produces a `NaN minutes` interval
 * (red-team ATTACK-2). Returns the validated millisecond threshold.
 */
export function resolveIdleThresholdMs(): number {
  const raw = process.env.ARTH_IDLE_THRESHOLD_MS;
  if (raw == null || raw === "") return 12 * 60 * 1000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ARTH_IDLE_THRESHOLD_MS=${JSON.stringify(raw)} — must be a positive finite number (milliseconds).`,
    );
  }
  return parsed;
}

// ATTACK-2 fix: shared validator ensures NaN / non-positive env values
// fail-fast at startup instead of silently producing a `NaN minutes` SQL interval.
export const IDLE_THRESHOLD_MS = resolveIdleThresholdMs();

export function startReconciliationWorker(): void {
  const WORKER_INTERVAL_MS = 60_000; // 60 seconds
  const thresholdMs = resolveIdleThresholdMs(); // throws on bad env var

  reconciliationInterval = setInterval(async () => {
    try {
      const db = getDb();
      // ATTACK-2 fix: millisecond arithmetic in SQL rather than constructing an
      // INTERVAL string. Eliminates the rounding error on sub-minute thresholds and
      // the NaN-string failure mode entirely.
      // ATTACK-7 fix: skip manual_override rows so the reconciler never overwrites
      // a developer's manual boundary_reason='manual' with 'idle_gap'.
      const closed = await db.execute(sql`
        UPDATE session_segments
        SET
          ended_at = last_activity_at,
          boundary_reason = 'idle_gap',
          duration_ms = EXTRACT(EPOCH FROM (last_activity_at - started_at)) * 1000,
          updated_at = NOW()
        WHERE
          ended_at IS NULL
          AND manual_override = 0
          AND last_activity_at < NOW() - (${thresholdMs}::bigint * INTERVAL '1 millisecond')
        RETURNING id
      `);

      const count = closed.length;
      if (count > 0) {
        console.log(`[reconciler] closed ${count} orphaned segment(s) past idle threshold`);
      }
    } catch (err) {
      console.error("[reconciler] tick failed:", err instanceof Error ? err.message : String(err));
    }
  }, WORKER_INTERVAL_MS);
}

export function stopReconciliationWorker(): void {
  if (reconciliationInterval) {
    clearInterval(reconciliationInterval);
    reconciliationInterval = null;
  }
}
