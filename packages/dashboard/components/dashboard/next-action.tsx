import type { Insight } from "@arth/engine";
import { CoachCard } from "./coach-card";

interface NextActionProps {
  insights: Insight[];
}

export function NextAction({ insights }: NextActionProps) {
  const actionable = insights.filter((i) => i.actionable);

  if (actionable.length === 0) return null;

  return (
    <div className="space-y-3" data-testid="next-action">
      <h2 className="text-sm font-semibold text-zinc-400 uppercase tracking-wider">
        Next Actions
      </h2>
      <div className="space-y-2">
        {actionable.map((insight) => (
          <CoachCard key={insight.id} insight={insight} />
        ))}
      </div>
    </div>
  );
}
