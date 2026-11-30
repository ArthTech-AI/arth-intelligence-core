import { describe, it, expect } from "vitest";
import { sevenDaysAgo, todayMidnightIso } from "../date-helpers";

describe("sevenDaysAgo", () => {
  it("returns a date 7 days before now", () => {
    const now = Date.now();
    const result = sevenDaysAgo();
    const diff = now - result.getTime();
    expect(diff).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000 - 100);
    expect(diff).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000 + 100);
  });
});

describe("todayMidnightIso", () => {
  it("returns an ISO string representing local midnight", () => {
    const result = todayMidnightIso();
    // Parse back: the Date's local hour/minute/second/ms must be zero
    const d = new Date(result);
    expect(d.getHours()).toBe(0);
    expect(d.getMinutes()).toBe(0);
    expect(d.getSeconds()).toBe(0);
    expect(d.getMilliseconds()).toBe(0);
  });
});
