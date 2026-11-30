"use client";

import { useEffect, useState } from "react";

interface TimestampProps {
  date: Date | string | null;
  className?: string;
  /** Override the default month/day/hour/minute shape. */
  options?: Intl.DateTimeFormatOptions;
}

const DEFAULT_FORMAT: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
};

function isoOf(input: Date | string | null): string | null {
  if (input == null) return null;
  const d = typeof input === "string" ? new Date(input) : input;
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function formatClient(iso: string | null, options: Intl.DateTimeFormatOptions): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, options);
}

/**
 * Client-rendered timestamp. ALWAYS formats in the user's browser timezone.
 *
 * SSR contract: server returns the raw ISO string so a) it's still readable
 * if JS is disabled, b) there's no hydration mismatch from container-TZ
 * formatting. The client's useEffect swaps the ISO for the locale-formatted
 * version on first render.
 */
export function Timestamp({ date, className, options }: TimestampProps) {
  const iso = isoOf(date);
  const opts = options ?? DEFAULT_FORMAT;
  // Initial state == ISO. Avoids hydration mismatch + makes the SSR fallback
  // unambiguous (UTC) until the browser hydrates.
  const [text, setText] = useState<string>(iso ?? "—");

  useEffect(() => {
    setText(formatClient(iso, opts));
  }, [iso, opts]);

  return <span className={className} suppressHydrationWarning>{text}</span>;
}
