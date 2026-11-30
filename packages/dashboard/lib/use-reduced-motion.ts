/**
 * useReducedMotion — read the user's OS-level motion preference (M2.3 / #56).
 *
 * Returns true when `(prefers-reduced-motion: reduce)` matches. Components
 * use this to gate glow flashes, value-tween animations, and slide-in
 * transitions per WCAG 2.1 SC 2.3.3 (Animation from Interactions).
 *
 * SSR-safe: returns false during server render so the first paint matches
 * the no-preference default; updates after mount when the matchMedia query
 * is queryable.
 */

"use client";

import { useEffect, useState } from "react";

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const handler = (ev: MediaQueryListEvent): void => setReduced(ev.matches);
    // Both addEventListener (modern) and addListener (Safari fallback) supported.
    if (mq.addEventListener) {
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
    mq.addListener(handler);
    return () => mq.removeListener(handler);
  }, []);

  return reduced;
}
