/**
 * NeedsAttention — the Hub's actionable-events line, replacing the old
 * ActivityFeed (which only mirrored the sessions list).
 *
 * Shows only events that demand a decision or a look: failed runs and runs
 * waiting on the user or a gate. When there is nothing to show, renders a
 * single quiet line instead of card chrome — "all quiet" is the payoff state
 * for a pulse-check visit, not an empty box.
 *
 * Server component: receives the already-fetched cross-project run rows.
 */

import Link from "next/link";
import type { CrossProjectRunRow } from "@/lib/queries-runs";

const ATTENTION_STATUSES = new Set(["failed", "awaiting_user", "awaiting_gate"]);

const STATUS_DOT: Record<string, string> = {
  failed: "bg-red-400",
  awaiting_user: "bg-amber-400",
  awaiting_gate: "bg-amber-400",
};

const STATUS_LABEL: Record<string, string> = {
  failed: "Failed",
  awaiting_user: "Needs input",
  awaiting_gate: "At gate",
};

function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    const diffMs = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 2) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  } catch {
    return "—";
  }
}

export function NeedsAttention({ runs }: { runs: CrossProjectRunRow[] }) {
  const items = runs.filter((r) => ATTENTION_STATUSES.has(r.status));

  if (items.length === 0) {
    return (
      <p className="text-xs text-zinc-500 text-center py-2" data-testid="hub-all-quiet">
        All quiet — no failures or pending gates.
      </p>
    );
  }

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm" data-testid="hub-needs-attention">
      <div className="px-4 py-3 border-b border-zinc-800">
        <p className="text-[10px] text-zinc-500 uppercase tracking-widest font-medium">Needs attention</p>
      </div>
      <div className="divide-y divide-zinc-800/60">
        {items.map((r) => (
          <Link
            key={r.id}
            href={`/runs/${encodeURIComponent(r.id)}`}
            className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/40 transition-colors"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${STATUS_DOT[r.status] ?? "bg-zinc-500"}`}
              aria-hidden="true"
            />
            <span className={`text-[10px] uppercase tracking-widest font-medium w-20 flex-shrink-0 ${r.status === "failed" ? "text-red-400" : "text-amber-400"}`}>
              {STATUS_LABEL[r.status] ?? r.status}
            </span>
            <span className="flex-1 text-xs text-zinc-300 truncate">{r.goal}</span>
            <span className="text-[10px] text-zinc-500 whitespace-nowrap flex-shrink-0">
              {formatRelative(r.endedAt ?? r.startedAt ?? r.createdAt)}
            </span>
          </Link>
        ))}
      </div>
    </div>
  );
}
