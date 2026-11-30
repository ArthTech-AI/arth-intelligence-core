/**
 * Tests for db-time.ts — tz-naive Postgres timestamps must be interpreted
 * as UTC regardless of the runtime's local timezone.
 */

import { describe, it, expect } from "vitest";
import { utcIso } from "../db-time";

describe("utcIso", () => {
  it("interprets a naive Postgres timestamp as UTC", () => {
    expect(utcIso("2026-07-25 15:07:25.039")).toBe("2026-07-25T15:07:25.039Z");
  });

  it("interprets a naive T-separated timestamp as UTC", () => {
    expect(utcIso("2026-07-25T15:07:25")).toBe("2026-07-25T15:07:25.000Z");
  });

  it("passes through a Z-suffixed ISO string unchanged in meaning", () => {
    expect(utcIso("2026-07-25T15:07:25.000Z")).toBe("2026-07-25T15:07:25.000Z");
  });

  it("respects an explicit offset", () => {
    expect(utcIso("2026-07-25 15:07:25+02:00")).toBe("2026-07-25T13:07:25.000Z");
    expect(utcIso("2026-07-25 15:07:25+02")).toBe("2026-07-25T13:07:25.000Z");
  });

  it("returns null for null, undefined, empty, and garbage", () => {
    expect(utcIso(null)).toBeNull();
    expect(utcIso(undefined)).toBeNull();
    expect(utcIso("")).toBeNull();
    expect(utcIso("   ")).toBeNull();
    expect(utcIso("not-a-date")).toBeNull();
  });

  it("is independent of the runtime timezone (regression: run list showed UTC wall-clock)", () => {
    // Whatever TZ vitest runs in, a naive DB string must map to the same instant.
    const iso = utcIso("2026-07-25 14:51:45.55");
    expect(iso).toBe("2026-07-25T14:51:45.550Z");
    expect(new Date(iso!).getTime()).toBe(Date.UTC(2026, 6, 25, 14, 51, 45, 550));
  });
});
