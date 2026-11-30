import { StatBox } from "@/components/shared/stat-box";

interface GlobalStatsProps {
  projects: number;
  sessionsToday: number;
  costToday: number | null;
  costTotal: number | null;
  costDelta?: { value: number; direction: "up" | "down" };
}

export function GlobalStats({
  projects,
  sessionsToday,
  costToday,
  costTotal,
  costDelta,
}: GlobalStatsProps) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <StatBox label="PROJECTS" value={String(projects)} color="green" />
      <StatBox label="SESSIONS TODAY" value={String(sessionsToday)} color="cyan" />
      <StatBox label="COST TODAY" value={costToday === null ? "Unknown" : `$${costToday.toFixed(2)}`} color="yellow" delta={costDelta} />
      <StatBox label="TOTAL" value={costTotal === null ? "Unknown" : `$${costTotal.toFixed(2)}`} color="yellow" />
    </div>
  );
}
