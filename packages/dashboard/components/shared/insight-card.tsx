"use client";

type InsightCategory = "toolkit" | "workflow" | "cost" | "quality";

interface InsightCardProps {
  title: string;
  description: string;
  value: number | string;
  unit: string;
  category: string;
  confidence: number;
  actionable: boolean;
  dataPoints: number;
}

const categoryColorMap: Record<InsightCategory, {
  text: string;
  border: string;
  bg: string;
  bar: string;
}> = {
  toolkit: { text: "text-indigo-400", border: "border-indigo-500/30", bg: "bg-indigo-500/10", bar: "bg-indigo-500" },
  workflow: { text: "text-emerald-400", border: "border-emerald-500/30", bg: "bg-emerald-500/10", bar: "bg-emerald-500" },
  cost: { text: "text-amber-400", border: "border-amber-500/30", bg: "bg-amber-500/10", bar: "bg-amber-500" },
  quality: { text: "text-violet-400", border: "border-violet-500/30", bg: "bg-violet-500/10", bar: "bg-violet-500" },
};

const fallbackColor = categoryColorMap.toolkit;

function resolveColor(category: string) {
  const normalized = category.toLowerCase() as InsightCategory;
  return categoryColorMap[normalized] ?? fallbackColor;
}

function clampConfidence(confidence: number): number {
  return Math.min(100, Math.max(0, confidence));
}

export function InsightCard({
  title,
  description,
  value,
  unit,
  category,
  confidence,
  actionable,
  dataPoints,
}: InsightCardProps) {
  const colors = resolveColor(category);
  const confidenceClamped = clampConfidence(confidence);

  return (
    <div
      className={`relative bg-zinc-900 border border-zinc-800 rounded-sm p-4 transition-colors`}
      data-testid="insight-card"
    >
      {actionable && (
        <div className={`absolute left-0 top-0 bottom-0 w-[2px] rounded-l-sm ${colors.bar}`} aria-hidden="true" />
      )}

      <div className="flex items-center justify-between mb-3">
        <span className={`text-[10px] uppercase tracking-wider border px-2 py-0.5 rounded-sm ${colors.border} ${colors.bg} ${colors.text}`}>
          {category}
        </span>
        {actionable && (
          <span className={`text-[10px] uppercase tracking-wider ${colors.text}`}>
            Actionable
          </span>
        )}
      </div>

      <div className="flex items-baseline gap-2 mb-1">
        <span className={`text-2xl font-semibold leading-none ${colors.text}`}>
          {value}
        </span>
        <span className="font-mono text-xs text-zinc-500 uppercase">
          {unit}
        </span>
      </div>

      <p className="text-[13px] font-medium text-zinc-100 mb-2 leading-snug">
        {title}
      </p>

      <p className="font-mono text-xs text-zinc-400 leading-relaxed mb-4">
        {description}
      </p>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-zinc-500 uppercase w-16 flex-shrink-0">Conf.</span>
          <div className="flex-1 h-1.5 bg-zinc-800 rounded-full overflow-hidden">
            <div
              className={`h-full ${colors.bar} transition-all duration-500`}
              style={{ width: `${confidenceClamped}%` }}
              role="progressbar"
              aria-valuenow={confidenceClamped}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`Confidence: ${confidenceClamped}%`}
            />
          </div>
          <span className={`font-mono text-[10px] w-8 text-right ${colors.text}`}>
            {confidenceClamped}%
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[10px] text-zinc-500 uppercase w-16 flex-shrink-0">Data</span>
          <span className="font-mono text-[10px] text-zinc-500">
            {dataPoints.toLocaleString()} points
          </span>
        </div>
      </div>
    </div>
  );
}
