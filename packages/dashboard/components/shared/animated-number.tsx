/**
 * AnimatedNumber — value cell that briefly highlights on change (M2.3 / #56).
 *
 * Pure CSS-class approach (no animation lib added to deps). When `value`
 * changes, the wrapping span gets a `data-changed` attribute for ~400ms,
 * which Tailwind selects to apply a brief color/glow transition. Reduced-
 * motion users see the new value with no flash.
 *
 * Layout-stable: the span doesn't change size, only color. No CLS regressions.
 *
 * Usage:
 *   <AnimatedNumber value={segment.spanCount} format={(n) => `${n} spans`} />
 */

"use client";

import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "@/lib/use-reduced-motion";

const FLASH_MS = 400;

export interface AnimatedNumberProps {
  value: number;
  format?: (n: number) => string;
  className?: string;
  /** Override the flash duration in ms (tests). */
  flashMs?: number;
}

export function AnimatedNumber({
  value,
  format,
  className = "",
  flashMs = FLASH_MS,
}: AnimatedNumberProps) {
  const reduced = useReducedMotion();
  const previousValueRef = useRef(value);
  const [flashing, setFlashing] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (previousValueRef.current === value) return;
    previousValueRef.current = value;
    if (reduced) return; // skip the flash entirely

    setFlashing(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setFlashing(false);
      timerRef.current = null;
    }, flashMs);
  }, [value, reduced, flashMs]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <span
      data-changed={flashing ? "true" : undefined}
      className={`transition-colors duration-300 ease-out data-[changed=true]:text-emerald-300 ${className}`}
    >
      {format ? format(value) : value}
    </span>
  );
}
