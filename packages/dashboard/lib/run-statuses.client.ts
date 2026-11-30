/**
 * Client-safe mirror of the canonical run-status sets.
 *
 * The canonical source is @arth/engine (runs/repo.ts). Client components MUST
 * NOT value-import from @arth/engine — the package entry pulls server-only
 * modules (node:fs etc.) into the browser bundle and breaks `next build`
 * (UnhandledSchemeError: node:fs). Type-only imports are fine; value imports
 * are not.
 *
 * These literals are drift-guarded by lib/__tests__/run-statuses-client.test.ts,
 * which asserts equality with the engine's canonical arrays (tests run in Node,
 * where importing the engine is safe).
 */

export const ACTIVE_STATUSES_CLIENT = [
  "queued",
  "planning",
  "running",
  "paused",
  "awaiting_user",
  "awaiting_gate",
] as const;

export const COMPLETED_STATUSES_CLIENT = [
  "completed",
  "failed",
  "cancelled",
] as const;
