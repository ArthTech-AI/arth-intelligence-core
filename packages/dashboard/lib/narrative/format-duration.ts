/**
 * Client-safe duration formatter for the narrative layer.
 *
 * Lives here (not in queries-traces) so client components can import it
 * without dragging in the postgres driver. Identical formatting rules
 * to queries-traces.formatDuration — keep them in sync if the canonical
 * version ever changes.
 */
export function formatDuration(ms: number | null): string {
  if (!ms) return "—";
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = (secs % 60).toFixed(0);
  return `${mins}m ${rem}s`;
}
