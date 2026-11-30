import type { VelocityResult } from "@arth/engine";

interface TodaySummaryProps {
  sessionsToday: number;
  costToday: number | null;
  durationSecsToday: number;
  velocity: VelocityResult | null;
}

function formatDuration(secs: number): string {
  if (secs <= 0) return "0m";
  const hours = Math.floor(secs / 3600);
  const mins = Math.round((secs % 3600) / 60);
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function TodaySummary({ sessionsToday, costToday, durationSecsToday, velocity }: TodaySummaryProps) {
  const items: string[] = [
    `${sessionsToday} session${sessionsToday !== 1 ? "s" : ""}`,
    costToday === null ? "Unknown" : `$${costToday.toFixed(2)}`,
    `${formatDuration(durationSecsToday)} total`,
  ];

  if (velocity?.score !== null && velocity?.score !== undefined) {
    const trend = velocity.trendDelta !== null
      ? ` (${velocity.trendDelta >= 0 ? "+" : ""}${velocity.trendDelta})`
      : "";
    items.push(`Velocity: ${velocity.score}${trend}`);
  }

  return (
    <div
      className="bg-zinc-900 border border-zinc-800 rounded-sm px-4 py-2.5 flex items-center gap-0 text-xs text-zinc-400"
      data-testid="today-summary"
    >
      {items.map((item, i) => (
        <span key={i} className="flex items-center">
          <span>{item}</span>
          {i < items.length - 1 && (
            <span className="mx-3 text-zinc-700">|</span>
          )}
        </span>
      ))}
    </div>
  );
}
