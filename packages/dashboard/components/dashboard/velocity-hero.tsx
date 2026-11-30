"use client";

import type { VelocityResult } from "@arth/engine";

interface VelocityHeroProps {
  velocity: VelocityResult;
}

function TrendBadge({ trend, delta }: { trend: VelocityResult["trend"]; delta: number | null }) {
  if (!trend || delta === null) return null;

  if (trend === "stable") {
    return <span className="text-sm text-zinc-500">→ stable</span>;
  }

  const arrow = trend === "up" ? "↑" : "↓";
  const color = trend === "up" ? "text-emerald-400" : "text-red-400";
  return (
    <span className={`text-sm font-medium ${color}`}>
      {arrow}{Math.abs(delta)}
    </span>
  );
}

export function VelocityHero({ velocity }: VelocityHeroProps) {
  const hasScore = velocity.score !== null;

  const absoluteNumbers = velocity.absoluteNumbers;
  const weakestComponent = velocity.weakestComponent;

  function getCostComparison(avg: number, rolling: number): string {
    const diff = avg - rolling;
    if (Math.abs(diff) <= 1) return "same as";
    if (diff > 0) return "above";
    return "below";
  }

  function getBarColor(value: number | null): string {
    if (value === null) return "bg-zinc-700";
    return value >= 0.5 ? "bg-emerald-500" : "bg-amber-500";
  }

  const outcomeRate = velocity.components.outcomeRate;
  const toolkitCoverage = velocity.components.toolkitCoverage;
  const costEfficiency = velocity.components.costEfficiency;

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-6">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs font-medium text-zinc-500 uppercase tracking-wider mb-1">
            AI Effectiveness
          </p>
          <div className="flex items-baseline gap-3">
            <span
              className={`text-3xl font-bold leading-none ${
                hasScore ? "text-indigo-400" : "text-zinc-600"
              }`}
              data-testid="velocity-score"
            >
              {velocity.score !== null ? `${velocity.score}/100` : "–"}
            </span>
            {hasScore && (
              <div className="flex flex-col gap-1">
                <TrendBadge trend={velocity.trend} delta={velocity.trendDelta} />
                <span className="text-xs text-zinc-500">{velocity.sessionCount} sessions</span>
              </div>
            )}
          </div>

          {!hasScore && velocity.sessionCount > 0 && (
            <p className="text-xs text-zinc-600 mt-2">{velocity.label}</p>
          )}
          {!hasScore && velocity.sessionCount === 0 && (
            <p className="text-xs text-zinc-600 mt-2">No sessions yet</p>
          )}
        </div>
      </div>

      {hasScore && (
        <div className="mt-4 pt-4 border-t border-zinc-800 space-y-4" data-testid="velocity-breakdown">
          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-zinc-400">Sessions achieving their goal</span>
              <span className="text-xs text-zinc-500">
                {absoluteNumbers && absoluteNumbers.totalFacets > 0
                  ? `${absoluteNumbers.achievedCount} of ${absoluteNumbers.totalFacets} sessions`
                  : "–"}
              </span>
            </div>
            <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full ${getBarColor(outcomeRate)}`}
                style={{ width: `${outcomeRate !== null ? Math.round(outcomeRate * 100) : 0}%` }}
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-zinc-400">Toolkit breadth used</span>
              <span className="text-xs text-zinc-500">
                {absoluteNumbers && absoluteNumbers.availableToolkit > 0
                  ? `${absoluteNumbers.usedToolkit} of ${absoluteNumbers.availableToolkit} agents and skills`
                  : "–"}
              </span>
            </div>
            <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full ${getBarColor(toolkitCoverage)}`}
                style={{ width: `${toolkitCoverage !== null ? Math.round(toolkitCoverage * 100) : 0}%` }}
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-zinc-400">Cost per session vs average</span>
              <span className="text-xs text-zinc-500">
                {absoluteNumbers && absoluteNumbers.avgCostUsd > 0
                  ? `$${absoluteNumbers.avgCostUsd.toFixed(2)} avg — ${getCostComparison(absoluteNumbers.avgCostUsd, absoluteNumbers.rollingAvgCostUsd)} your 30-day average of $${absoluteNumbers.rollingAvgCostUsd.toFixed(2)}`
                  : "–"}
              </span>
            </div>
            <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full ${getBarColor(costEfficiency)}`}
                style={{ width: `${costEfficiency !== null ? Math.round(costEfficiency * 100) : 0}%` }}
              />
            </div>
          </div>

          {weakestComponent && (() => {
            const componentLabels: Record<string, string> = {
              outcomeRate: "Sessions achieving their goal",
              toolkitCoverage: "Toolkit breadth used",
              costEfficiency: "Cost per session vs average",
            };
            return (
              <div className="mt-3 pl-3 border-l-2 border-l-amber-500 bg-amber-500/10 rounded-r-sm py-2 pr-3">
                <p className="text-xs text-amber-400 font-medium mb-0.5">
                  Focus area: {componentLabels[weakestComponent.name] ?? weakestComponent.name}
                </p>
                <p className="text-xs text-zinc-400">{weakestComponent.suggestion}</p>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}
