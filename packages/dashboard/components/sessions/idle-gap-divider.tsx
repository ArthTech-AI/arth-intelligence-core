/**
 * IdleGapDivider — visual marker between two consecutive segments separated
 * by an idle gap (M3.1 / #53).
 *
 *   ⏸ idle 18 min
 *
 * Renders inline between segment cards in the segment list. Hover surfaces
 * the exact gap duration via title attribute. Reduced-motion safe (no
 * animation).
 */

import { formatSegmentDuration } from "@/lib/sessions-shared";

export interface IdleGapDividerProps {
  /** Gap duration in milliseconds. */
  gapMs: number;
}

export function IdleGapDivider({ gapMs }: IdleGapDividerProps) {
  const label = formatGap(gapMs);
  const exact = formatSegmentDuration(gapMs);
  return (
    <div
      className="flex items-center gap-2 px-4 py-1.5 border-b border-zinc-800/40 bg-zinc-950/40 text-[10px] text-zinc-600"
      role="separator"
      aria-label={`Idle gap of ${label} between segments`}
      title={`Idle gap: ${exact} between previous segment close and next segment start`}
    >
      <span className="text-zinc-700" aria-hidden="true">⏸</span>
      <span className="uppercase tracking-widest">idle {label}</span>
      <span className="flex-1 h-px bg-zinc-800/60" aria-hidden="true" />
    </div>
  );
}

/**
 * Compact gap label — coarse units for at-a-glance scanning, full precision
 * via the title attribute.
 *   < 1m  → "Ns"
 *   < 1h  → "Nm"
 *   ≥ 1h  → "Nh Mm"
 */
function formatGap(ms: number): string {
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}
