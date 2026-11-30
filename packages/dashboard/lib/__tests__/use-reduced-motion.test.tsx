/**
 * useReducedMotion — vitest jsdom tests (M2.3 / #56).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useReducedMotion } from "../use-reduced-motion";

let mediaListeners: ((ev: MediaQueryListEvent) => void)[] = [];
let mediaMatches = false;

function installMatchMedia(initialMatches: boolean): void {
  mediaMatches = initialMatches;
  mediaListeners = [];
  vi.stubGlobal("matchMedia", (_query: string) => ({
    matches: mediaMatches,
    media: _query,
    onchange: null,
    addEventListener: (type: string, fn: EventListener) => {
      if (type === "change") mediaListeners.push(fn as unknown as (ev: MediaQueryListEvent) => void);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      if (type === "change") {
        mediaListeners = mediaListeners.filter((f) => f !== (fn as unknown as (ev: MediaQueryListEvent) => void));
      }
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  }));
  // Attach to window so the hook's matchMedia lookup hits the stub.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: window.matchMedia,
    writable: true,
  });
}

beforeEach(() => {
  installMatchMedia(false);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useReducedMotion", () => {
  it("returns false when prefers-reduced-motion does not match", () => {
    const { result } = renderHook(() => useReducedMotion());
    expect(result.current).toBe(false);
  });

  it("returns true when prefers-reduced-motion matches on mount", () => {
    installMatchMedia(true);
    const { result } = renderHook(() => useReducedMotion());
    expect(result.current).toBe(true);
  });

  it("updates when the media query value changes", () => {
    const { result } = renderHook(() => useReducedMotion());
    expect(result.current).toBe(false);
    act(() => {
      mediaListeners.forEach((fn) =>
        fn({ matches: true } as unknown as MediaQueryListEvent),
      );
    });
    expect(result.current).toBe(true);
  });
});
