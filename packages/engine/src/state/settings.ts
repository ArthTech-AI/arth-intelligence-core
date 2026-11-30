/**
 * app_settings — tiny key/value store for runtime-toggleable engine behaviour.
 *
 * The dashboard and engine are separate processes sharing one database, so a
 * DB row is how a UI toggle reaches the engine without a redeploy. Reads on the
 * ingest hot path are cached in-process (short TTL) so we don't query per batch.
 */

import { eq } from "drizzle-orm";
import { appSettings } from "./schema.js";
import type { EngineDb } from "./db.js";

/** Gate for native-OTEL auto-experiment tagging. OFF unless explicitly enabled. */
export const NATIVE_AUTOTAG_KEY = "native_autotag_enabled";

const CACHE_TTL_MS = 2_000;
const cache = new Map<string, { value: unknown; at: number }>();

/** Read a setting's raw value, or null if unset. Not cached. */
export async function getAppSetting(db: EngineDb, key: string): Promise<unknown> {
  const rows = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}

/** Upsert a setting value. Used by the dashboard settings API. */
export async function setAppSetting(db: EngineDb, key: string, value: unknown): Promise<void> {
  await db
    .insert(appSettings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value, updatedAt: new Date() },
    });
  cache.delete(key);
}

/**
 * Is native-OTEL auto-experiment tagging enabled? Cached for CACHE_TTL_MS so the
 * ingest hot path doesn't hit the DB every batch. Defaults to false (and on any
 * read error) so a missing/unreachable setting never silently tags everything.
 */
export async function isNativeAutoTagEnabled(db: EngineDb): Promise<boolean> {
  const now = Date.now();
  const hit = cache.get(NATIVE_AUTOTAG_KEY);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value === true;

  let value = false;
  try {
    const raw = await getAppSetting(db, NATIVE_AUTOTAG_KEY);
    value = raw === true || raw === "true";
  } catch {
    value = false;
  }
  cache.set(NATIVE_AUTOTAG_KEY, { value, at: now });
  return value;
}

/** Test/standalone helper — clear the in-process cache. */
export function clearSettingsCache(): void {
  cache.clear();
}
