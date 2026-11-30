/**
 * knowledge-freshness — unit tests for the freshness badge helper.
 *
 * Uses vi.useFakeTimers to pin Date.now() for deterministic day-diff assertions.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { freshnessOf, STALE_THRESHOLD_DAYS } from "../knowledge-freshness";

// Pin "now" to a known point so diffs are deterministic.
const NOW = new Date("2026-07-05T12:00:00.000Z").getTime();

function daysAgo(n: number): string {
  return new Date(NOW - n * 86_400_000).toISOString();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("freshnessOf", () => {
  // ── null / missing ────────────────────────────────────────────────────────

  it("returns stale=true + 'Never calibrated' for null", () => {
    const r = freshnessOf(null);
    expect(r.stale).toBe(true);
    expect(r.label).toBe("Never calibrated");
  });

  // ── today (same day) ──────────────────────────────────────────────────────

  it("returns stale=false + 'Today' for 0 days ago", () => {
    const r = freshnessOf(daysAgo(0));
    expect(r.stale).toBe(false);
    expect(r.label).toBe("Today");
  });

  // ── 1 day ago ─────────────────────────────────────────────────────────────

  it("returns '1 day ago' for exactly 1 day ago", () => {
    const r = freshnessOf(daysAgo(1));
    expect(r.label).toBe("1 day ago");
    expect(r.stale).toBe(false);
  });

  // ── within a week ─────────────────────────────────────────────────────────

  it("returns 'N days ago' for 2–6 days ago", () => {
    expect(freshnessOf(daysAgo(2)).label).toBe("2 days ago");
    expect(freshnessOf(daysAgo(5)).label).toBe("5 days ago");
    expect(freshnessOf(daysAgo(6)).label).toBe("6 days ago");
  });

  // ── within a month ────────────────────────────────────────────────────────

  it("returns 'Nw ago' for 7–29 days ago", () => {
    expect(freshnessOf(daysAgo(7)).label).toBe("1w ago");
    expect(freshnessOf(daysAgo(14)).label).toBe("2w ago");
    expect(freshnessOf(daysAgo(21)).label).toBe("3w ago");
    expect(freshnessOf(daysAgo(28)).label).toBe("4w ago");
  });

  // ── within a year ─────────────────────────────────────────────────────────

  it("returns 'Nmo ago' for 30–364 days ago", () => {
    expect(freshnessOf(daysAgo(30)).label).toBe("1mo ago");
    expect(freshnessOf(daysAgo(60)).label).toBe("2mo ago");
    expect(freshnessOf(daysAgo(180)).label).toBe("6mo ago");
  });

  it("returns 'Ny ago' for 365+ days ago", () => {
    expect(freshnessOf(daysAgo(365)).label).toBe("1y ago");
    expect(freshnessOf(daysAgo(730)).label).toBe("2y ago");
  });

  // ── staleness threshold ───────────────────────────────────────────────────

  it(`is NOT stale at exactly ${STALE_THRESHOLD_DAYS} days`, () => {
    expect(freshnessOf(daysAgo(STALE_THRESHOLD_DAYS)).stale).toBe(false);
  });

  it(`IS stale at ${STALE_THRESHOLD_DAYS + 1} days`, () => {
    expect(freshnessOf(daysAgo(STALE_THRESHOLD_DAYS + 1)).stale).toBe(true);
  });

  it("is stale for any date older than the threshold", () => {
    expect(freshnessOf(daysAgo(30)).stale).toBe(true);
    expect(freshnessOf(daysAgo(365)).stale).toBe(true);
  });

  // ── edge: future timestamp ────────────────────────────────────────────────

  it("handles a future timestamp without throwing", () => {
    const future = new Date(NOW + 86_400_000).toISOString();
    const r = freshnessOf(future);
    expect(r.stale).toBe(false);
    expect(r.label).toBeDefined();
  });

  // ── empty state coverage ──────────────────────────────────────────────────

  it("empty index state: null date maps to stale=true for empty-state copy", () => {
    const { stale, label } = freshnessOf(null);
    expect(stale).toBe(true);
    expect(label).toContain("Never");
  });
});
