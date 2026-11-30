/**
 * settings-cache.test.ts — unit tests for the app_settings in-process cache (A7).
 *
 * Verifies:
 *   - TTL is 2 000 ms (not the old 15 000 ms)
 *   - Within the TTL window, a second call is served from cache (no extra DB query)
 *   - After TTL expires, the next call re-queries the DB
 *   - setAppSetting busts the cache immediately so toggles are picked up without delay
 *
 * Uses vi.useFakeTimers so the test runs instantly.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isNativeAutoTagEnabled,
  setAppSetting,
  clearSettingsCache,
  NATIVE_AUTOTAG_KEY,
} from "../state/settings.js";
import type { EngineDb } from "../state/db.js";

// ─── Mock DB ─────────────────────────────────────────────────────────────────

function makeDb(returnValue: unknown): EngineDb {
  const limit = vi.fn().mockResolvedValue(returnValue ? [{ value: returnValue }] : []);
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  const select = vi.fn().mockReturnValue({ from });
  const onConflictDoUpdate = vi.fn().mockResolvedValue(undefined);
  const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
  const insert = vi.fn().mockReturnValue({ values });
  return { select, insert } as unknown as EngineDb;
}

// ─── Setup / Teardown ─────────────────────────────────────────────────────────

beforeEach(() => {
  clearSettingsCache();
  vi.useFakeTimers();
});

afterEach(() => {
  clearSettingsCache();
  vi.useRealTimers();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("isNativeAutoTagEnabled — cache TTL is 2 000 ms", () => {
  it("caches the result on the first call (no second DB query within TTL)", async () => {
    const db = makeDb(true);
    const select = db.select as ReturnType<typeof vi.fn>;

    const first = await isNativeAutoTagEnabled(db);
    expect(first).toBe(true);
    expect(select).toHaveBeenCalledTimes(1);

    // Advance 1 999 ms — still within the 2 000 ms TTL.
    vi.advanceTimersByTime(1_999);

    const second = await isNativeAutoTagEnabled(db);
    expect(second).toBe(true);
    // Must NOT have queried the DB again.
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("re-queries after the 2 000 ms TTL expires", async () => {
    const db = makeDb(true);
    const select = db.select as ReturnType<typeof vi.fn>;

    await isNativeAutoTagEnabled(db);
    expect(select).toHaveBeenCalledTimes(1);

    // Advance past the 2 000 ms TTL.
    vi.advanceTimersByTime(2_001);

    await isNativeAutoTagEnabled(db);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("does NOT cache for the old 15 000 ms window (would still hit DB after 2 001 ms)", async () => {
    const db = makeDb(false);
    const select = db.select as ReturnType<typeof vi.fn>;

    await isNativeAutoTagEnabled(db);
    vi.advanceTimersByTime(2_001);
    await isNativeAutoTagEnabled(db);

    // If TTL were 15 000 ms this second call would be a cache hit (select called once).
    // With 2 000 ms TTL, it re-queries.
    expect(select).toHaveBeenCalledTimes(2);
  });
});

describe("setAppSetting — busts cache immediately", () => {
  it("forces a fresh DB read on the next isNativeAutoTagEnabled call", async () => {
    const db = makeDb(false);
    const select = db.select as ReturnType<typeof vi.fn>;

    // Prime the cache.
    await isNativeAutoTagEnabled(db);
    expect(select).toHaveBeenCalledTimes(1);

    // setAppSetting should delete the cache entry.
    await setAppSetting(db, NATIVE_AUTOTAG_KEY, true);

    // Next read must go to the DB even though TTL hasn't expired.
    await isNativeAutoTagEnabled(db);
    expect(select).toHaveBeenCalledTimes(2);
  });
});
