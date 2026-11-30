/**
 * arth-memory attachment — env + boot probe (integration plan Phase 0/2).
 *
 * ARTH_MEMORY_URL unset ⇒ the whole integration is off: sink, why-panels,
 * sandbox env injection, and run gates all silently disable (fail-open, F8).
 * When set, the engine probes it once at boot (and lazily on demand) and
 * only then turns the features on.
 */

export function memoryUrl(): string | null {
  const raw = process.env.ARTH_MEMORY_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

export function memoryJwtSecret(): string | null {
  const raw = process.env.ARTH_MEMORY_JWT_SECRET?.trim();
  return raw || null;
}

/** Config present — says nothing about reachability. */
export function memoryConfigured(): boolean {
  return memoryUrl() !== null;
}

let attached: boolean | null = null;
let lastProbeAt = 0;
const PROBE_TTL_MS = 60_000;

/** Probe GET {ARTH_MEMORY_URL}/health with a short timeout. Never throws. */
export async function probeMemory(): Promise<boolean> {
  const base = memoryUrl();
  if (!base) {
    attached = false;
    return false;
  }
  try {
    const res = await fetch(`${base}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    attached = res.ok;
  } catch {
    attached = false;
  }
  lastProbeAt = Date.now();
  return attached;
}

/**
 * Cached attachment state. Synchronous so hot paths (executors, panels) can
 * branch without awaiting; kicks off a background re-probe when stale.
 */
export function isMemoryAttached(): boolean {
  if (!memoryConfigured()) return false;
  if (attached === null || Date.now() - lastProbeAt > PROBE_TTL_MS) {
    void probeMemory();
  }
  return attached === true;
}

/** Boot-time probe with a log line; called from startServer. */
export async function initMemoryAttachment(): Promise<void> {
  if (!memoryConfigured()) {
    return; // silent — absence of ARTH_MEMORY_URL means "not in use"
  }
  const ok = await probeMemory();
  console.log(
    ok
      ? `[arth-engine] arth-memory attached at ${memoryUrl()} — sink, why-panels, sandbox env, run gates enabled`
      : `[arth-engine] ARTH_MEMORY_URL set (${memoryUrl()}) but unreachable — memory features stay off until it responds`,
  );
}

/** Test hook: reset the cached probe state. */
export function resetMemoryAttachment(): void {
  attached = null;
  lastProbeAt = 0;
}
