"use client";

/**
 * StatStrip — 3 answer tiles for the Hub: "Is anything live?", "What did
 * today cost?", "Did anything fail?". Each tile links to its lens page.
 *
 * Zero values are never colored — color is reserved for state that needs
 * attention (emerald = live, amber = spend, red = failures), so an all-quiet
 * Hub reads as all-zinc at a glance.
 *
 * Client component so it can read prefers-reduced-motion and animate on mount.
 * Receives pre-fetched HubStats from the parent RSC page; no client-side fetching.
 *
 * Motion: 150ms opacity + translateY fade-in on mount, skipped when
 * prefers-reduced-motion: reduce is set (WCAG 2.1 SC 2.3.3).
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { formatCost } from "@/lib/format-currency";
import type { HubStats } from "@/lib/queries-hub-stats";

// ─── Sub-components ───────────────────────────────────────────────────────────

interface TileProps {
  label: string;
  value: string;
  href: string;
  valueColor?: string;
  badge?: React.ReactNode;
}

function Tile({ label, value, href, valueColor = "text-zinc-100", badge }: TileProps) {
  return (
    <Link
      href={href}
      className="bg-zinc-900 border border-zinc-800 hover:border-zinc-700 rounded-sm px-4 py-3 flex flex-col gap-1.5 min-w-0 transition-colors"
    >
      <div className="flex items-center gap-1.5">
        <span className="text-[10px] text-zinc-500 uppercase tracking-widest font-medium truncate">
          {label}
        </span>
        {badge}
      </div>
      <span className={`text-xl font-semibold leading-none tabular-nums ${valueColor}`}>
        {value}
      </span>
    </Link>
  );
}

/** Pulsing green dot — indicates live / active state. */
function LiveDot() {
  return (
    <span
      className="relative flex h-1.5 w-1.5 flex-shrink-0"
      aria-label="live"
      title="Activity is live"
    >
      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
      <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-500" />
    </span>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

interface StatStripProps {
  stats: HubStats;
}

export function StatStrip({ stats }: StatStripProps) {
  const reduced = useReducedMotion();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Mount animation: fade + slide up. Skipped when prefers-reduced-motion is set.
  const animationStyle =
    !reduced
      ? {
          opacity: mounted ? 1 : 0,
          transform: mounted ? "translateY(0)" : "translateY(6px)",
          transition: "opacity 150ms ease, transform 150ms ease",
        }
      : {};

  const { liveSessionsCount, activeRunsCount, costToday, failures24h } = stats;

  const liveNow = (liveSessionsCount ?? 0) + (activeRunsCount ?? 0);

  return (
    <div className="grid grid-cols-3 gap-3" style={animationStyle}>
      <Tile
        label="Live now"
        value={String(liveNow)}
        href="/traces"
        valueColor={liveNow > 0 ? "text-emerald-400" : "text-zinc-400"}
        badge={liveNow > 0 ? <LiveDot /> : undefined}
      />
      <Tile
        label="Cost today"
        value={costToday != null ? formatCost(costToday) : "—"}
        href="/traces"
        valueColor={(costToday ?? 0) > 0 ? "text-amber-400" : "text-zinc-400"}
      />
      <Tile
        label="Failed (24h)"
        value={String(failures24h ?? 0)}
        href="/runs"
        valueColor={(failures24h ?? 0) > 0 ? "text-red-400" : "text-zinc-400"}
      />
    </div>
  );
}
