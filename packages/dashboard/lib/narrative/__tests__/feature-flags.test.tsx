/**
 * Regression tests for the feature-flags hook.
 *
 * - ATTACK-2 (CRITICAL): localStorage.getItem can throw SecurityError when
 *   storage is blocked (Privacy Badger, Firefox ETP). Hook must not throw.
 * - ATTACK-3 (HIGH): SSR returns true; reading localStorage during the first
 *   client render would cause a hydration mismatch when storage holds "false".
 *   Hook must default to true on first render and update via useEffect.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act } from "@testing-library/react";
import { useNarrativeFlag } from "@/lib/feature-flags";

let originalLocalStorage: Storage | undefined;

beforeEach(() => {
  originalLocalStorage = window.localStorage;
});

afterEach(() => {
  Object.defineProperty(window, "localStorage", {
    value: originalLocalStorage,
    configurable: true,
  });
  vi.restoreAllMocks();
});

function Probe({ onValue }: { onValue: (v: boolean) => void }) {
  const v = useNarrativeFlag();
  onValue(v);
  return null;
}

describe("useNarrativeFlag — localStorage throws", () => {
  it("returns true (default) when localStorage.getItem throws SecurityError", async () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: () => {
          throw new DOMException("Storage is blocked", "SecurityError");
        },
        setItem: vi.fn(),
        removeItem: vi.fn(),
        clear: vi.fn(),
        key: vi.fn(),
        length: 0,
      } as unknown as Storage,
    });

    const seen: boolean[] = [];
    await act(async () => {
      render(<Probe onValue={(v) => seen.push(v)} />);
    });

    // Should have rendered (no crash) and resolved to default true.
    expect(seen).toContain(true);
  });
});

describe("useNarrativeFlag — SSR/hydration safety", () => {
  it("defaults to true on the very first render even when localStorage holds 'false'", () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: () => "false",
        setItem: vi.fn(),
        removeItem: vi.fn(),
        clear: vi.fn(),
        key: vi.fn(),
        length: 0,
      } as unknown as Storage,
    });

    const seen: boolean[] = [];
    render(<Probe onValue={(v) => seen.push(v)} />);

    // First render must be true (matches SSR snapshot). The useEffect tick
    // that flips to false runs after mount; we capture only the synchronous
    // render here by not wrapping in act().
    expect(seen[0]).toBe(true);
  });

  it("updates to false after useEffect runs when localStorage holds 'false'", async () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: () => "false",
        setItem: vi.fn(),
        removeItem: vi.fn(),
        clear: vi.fn(),
        key: vi.fn(),
        length: 0,
      } as unknown as Storage,
    });

    const seen: boolean[] = [];
    await act(async () => {
      render(<Probe onValue={(v) => seen.push(v)} />);
    });

    // After useEffect runs, the value should have updated to false.
    expect(seen.at(-1)).toBe(false);
  });
});
