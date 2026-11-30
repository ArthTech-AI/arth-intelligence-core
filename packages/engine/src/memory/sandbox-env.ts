/**
 * Sandbox env injection for arth-memory (Phase 2) — cloud executors inject
 * ARTH_MEMORY_URL plus a short-lived project-scoped JWT into the sandbox the
 * same way ARTH_QUESTIONS_URL is injected. Empty when memory is off/away, so
 * the sandbox sees nothing and behaves exactly as before (F8).
 */

import { isMemoryAttached, memoryJwtSecret, memoryUrl } from "./config.js";
import { mintArthJwt } from "./jwt.js";

/** Long enough for a cloud run, short enough to be disposable. */
const SANDBOX_JWT_TTL_SECONDS = 4 * 3600;

export function memorySandboxEnv(opts: {
  runId: string;
  /** Canonical project id / arth-memory scope key (owner/repo slug, F1). */
  scopeKey: string;
}): Record<string, string> {
  if (!isMemoryAttached()) return {};
  const url = memoryUrl();
  if (!url) return {};
  const env: Record<string, string> = { ARTH_MEMORY_URL: url };
  const secret = memoryJwtSecret();
  if (secret) {
    env.ARTH_MEMORY_JWT = mintArthJwt({
      sub: `svc:arth-intelligence:run:${opts.runId}`,
      role: "writer",
      scopeKeys: [opts.scopeKey],
      ttlSeconds: SANDBOX_JWT_TTL_SECONDS,
      secret,
    });
  }
  return env;
}
