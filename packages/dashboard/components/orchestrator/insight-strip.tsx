import type { Insight } from "@arth/engine";

interface InsightStripProps {
  insights: Insight[];
  projectId: string;
}

const categoryColors: Record<string, string> = {
  toolkit: "text-indigo-400 border-indigo-500/30",
  workflow: "text-emerald-400 border-emerald-500/30",
  cost: "text-amber-400 border-amber-500/30",
  quality: "text-violet-400 border-violet-500/30",
};

export function InsightStrip({ insights }: InsightStripProps) {
  const top = insights.find((i) => i.actionable) ?? insights[0];
  if (!top) return null;

  const colorClass = categoryColors[top.category] ?? "text-zinc-400 border-zinc-700";

  return (
    <div className="border border-zinc-800 bg-zinc-900/50 rounded-sm px-4 py-3">
      <div className="flex items-center gap-3">
        <span className={`text-[10px] uppercase tracking-wider border px-1.5 py-0.5 rounded-sm ${colorClass}`}>
          {top.category}
        </span>
        <span className="font-mono text-[11px] text-zinc-300">
          {top.title}
        </span>
        <span className="ml-auto font-mono text-[10px] text-zinc-400">
          {top.metric.value}{" "}
          <span className="text-zinc-600">{top.metric.unit}</span>
        </span>
        {insights.length > 1 && (
          <span className="text-[10px] text-zinc-600">
            +{insights.length - 1} more
          </span>
        )}
      </div>
    </div>
  );
}
