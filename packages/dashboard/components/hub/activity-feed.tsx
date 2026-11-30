/**
 * ActivityFeed — renders the 8 most recent cross-lens events on the Hub.
 *
 * Server component: receives pre-fetched ActivityEvent[] from the RSC page.
 * Each event is a colored dot + text + relative timestamp, linked to its
 * detail page (/sessions/{id} or /runs/{id}).
 */

import Link from "next/link";
import type { ActivityEvent, ActivityKind } from "@/lib/queries-activity";

// ─── Dot color per event kind ─────────────────────────────────────────────────

const KIND_DOT: Record<ActivityKind, string> = {
  session_started: "bg-emerald-400",
  session_ended: "bg-zinc-500",
  run_created: "bg-indigo-400",
  run_phase_done: "bg-amber-400",
  calibrate_done: "bg-violet-400",
};

const KIND_LABEL: Record<ActivityKind, string> = {
  session_started: "Session",
  session_ended: "Session",
  run_created: "Run",
  run_phase_done: "Phase",
  calibrate_done: "Calibrate",
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatRelative(iso: string): string {
  try {
    const diffMs = Date.now() - new Date(iso).getTime();
    if (Number.isNaN(diffMs)) return "—";
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 2) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  } catch {
    return "—";
  }
}

// ─── Components ───────────────────────────────────────────────────────────────

interface ActivityFeedProps {
  events: ActivityEvent[];
}

export function ActivityFeed({ events }: ActivityFeedProps) {
  if (events.length === 0) {
    return (
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm">
        <div className="px-4 py-3 border-b border-zinc-800">
          <p className="text-[9px] text-zinc-500 uppercase tracking-widest font-medium">Recent</p>
          <h2 className="text-sm font-semibold text-zinc-100 mt-0.5">Activity</h2>
        </div>
        <p className="px-4 py-6 text-xs text-zinc-500 text-center">No activity yet</p>
      </div>
    );
  }

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm flex flex-col">
      <div className="px-4 py-3 border-b border-zinc-800">
        <p className="text-[9px] text-zinc-500 uppercase tracking-widest font-medium">Recent</p>
        <h2 className="text-sm font-semibold text-zinc-100 mt-0.5">Activity</h2>
      </div>

      <div className="flex-1 divide-y divide-zinc-800/60">
        {events.map((ev) => {
          const dotColor = KIND_DOT[ev.kind] ?? "bg-zinc-500";
          const kindLabel = KIND_LABEL[ev.kind] ?? ev.kind;

          return (
            <Link
              key={ev.id}
              href={ev.href}
              className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/40 transition-colors"
            >
              {/* Colored dot */}
              <span
                className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${dotColor}`}
                aria-hidden="true"
              />

              {/* Kind badge */}
              <span className="text-[9px] text-zinc-500 uppercase tracking-widest w-14 flex-shrink-0 font-medium">
                {kindLabel}
              </span>

              {/* Event text */}
              <span className="flex-1 text-xs text-zinc-300 truncate">{ev.text}</span>

              {/* Relative timestamp */}
              <span className="text-[10px] text-zinc-500 whitespace-nowrap flex-shrink-0">
                {formatRelative(ev.ts)}
              </span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
