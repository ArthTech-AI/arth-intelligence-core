"use client";

import { useEffect, useState } from "react";

interface LiveTimerProps {
  startTime: string;
  isActive: boolean;
}

function formatElapsed(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m < 60) return `${m}m${s.toString().padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${(m % 60).toString().padStart(2, "0")}m`;
}

export function LiveTimer({ startTime, isActive }: LiveTimerProps) {
  const [elapsed, setElapsed] = useState(() => {
    const diff = Math.floor((Date.now() - new Date(startTime).getTime()) / 1000);
    return Math.max(0, diff);
  });

  useEffect(() => {
    if (!isActive) return;

    const interval = setInterval(() => {
      const diff = Math.floor((Date.now() - new Date(startTime).getTime()) / 1000);
      setElapsed(Math.max(0, diff));
    }, 1000);

    return () => clearInterval(interval);
  }, [startTime, isActive]);

  return (
    <span className={`font-mono text-xs whitespace-nowrap tabular-nums ${
      isActive ? "text-emerald-400" : "text-zinc-500"
    }`}>
      {formatElapsed(elapsed)}
    </span>
  );
}
