// ─── SkillCostBreakdown ───────────────────────────────────────────────────────
// Accurate per-skill cost attribution: every native cost datapoint
// (claude_code.cost.usage) mapped to the skill active at its timestamp. The rows
// sum to the session's true native total — no estimation, no fabrication. This is
// the answer to "No attributed turns yet" for sessions that emit cost only at the
// metric level (no per-span cost / empty turn_cost_facts).

"use client";

import { useState } from "react";
import { isThirdPartySkill, isModelName } from "@arth/shared";
import type { SkillCostAttribution } from "@/lib/queries-cost-rollup";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

interface Props {
  data: SkillCostAttribution;
}

function fmtCost(v: number): string {
  if (v <= 0) return "$0.00";
  return _formatCost(v);
}

function fmtModel(m: string | null): string {
  if (!m) return "unknown";
  if (/opus/i.test(m)) return "Opus";
  if (/haiku/i.test(m)) return "Haiku";
  if (/sonnet/i.test(m)) return "Sonnet";
  if (/fable/i.test(m)) return "Fable";
  return m;
}

export function SkillCostBreakdown({ data }: Props) {
  const [open, setOpen] = useState(false);
  if (data.rows.length === 0 || data.totalUsd <= 0) return null;

  // Group by skill (sum models), keep per-model split for the detail line.
  const bySkill = new Map<string, { cost: number; datapoints: number; models: Map<string, number> }>();
  for (const r of data.rows) {
    // A model name in skill_name is a watcher assistant-turn artifact, not a
    // skill — fold its cost into "(no skill)" so it never shows as a skill row.
    const skillKey = isModelName(r.skill) ? "(no skill)" : r.skill;
    const g = bySkill.get(skillKey) ?? { cost: 0, datapoints: 0, models: new Map() };
    g.cost += r.costUsd;
    g.datapoints += r.datapoints;
    const mk = fmtModel(r.model);
    g.models.set(mk, (g.models.get(mk) ?? 0) + r.costUsd);
    bySkill.set(skillKey, g);
  }
  const skills = [...bySkill.entries()].sort((a, b) => b[1].cost - a[1].cost);
  const total = data.totalUsd;

  return (
    <div
      className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden"
      data-testid="skill-cost-breakdown"
    >
      {/* Collapsible header — furled by default; total + top skills inline. Colorful toggle. */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={`group w-full flex items-center gap-3 px-4 py-3 text-left transition-colors ${
          open ? "bg-emerald-500/10 hover:bg-emerald-500/15" : "hover:bg-emerald-500/5"
        }`}
      >
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-emerald-400/40 bg-emerald-500/20 text-emerald-200 text-[10px] font-semibold group-hover:bg-emerald-500/30 group-hover:border-emerald-400/60 transition-colors flex-shrink-0">
          <span className={`transition-transform duration-150 ${open ? "rotate-90" : ""}`} aria-hidden="true">▶</span>
          {open ? "Hide" : "Details"}
        </span>
        <span className="text-[10px] text-zinc-400 uppercase tracking-widest">Cost by skill</span>
        <span className="text-xs text-zinc-100 tabular-nums font-mono font-semibold"><LegacyCost>{fmtCost(total)}</LegacyCost></span>
        {!open && (
          <span className="ml-auto hidden sm:flex items-center gap-3">
            {skills.slice(0, 3).map(([skill, g]) => (
              <span key={skill} className="text-[10px] tabular-nums">
                <span className={skill === "(no skill)" ? "text-zinc-500 italic" : "text-emerald-300"}>
                  {skill === "(no skill)" ? "conv" : `/${skill}`}
                </span>{" "}
                <span className="text-zinc-400 font-mono"><LegacyCost>{fmtCost(g.cost)}</LegacyCost></span>
              </span>
            ))}
          </span>
        )}
      </button>

      {open && (
      <>
      <div className="divide-y divide-zinc-800/40 border-t border-zinc-800">
        {skills.map(([skill, g]) => {
          const pct = total > 0 ? Math.round((g.cost / total) * 100) : 0;
          const isNoSkill = skill === "(no skill)";
          const isThirdParty = !isNoSkill && isThirdPartySkill(skill);
          const modelLine = [...g.models.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([m, c]) => `${m} ${legacyText(fmtCost(c))}`)
            .join(" · ");
          return (
            <div key={skill} className="px-4 py-2.5">
              <div className="flex items-baseline justify-between gap-3 mb-1">
                <span className="flex items-baseline gap-1.5 min-w-0">
                  <span className={`text-xs font-medium truncate ${isNoSkill ? "text-zinc-500 italic" : isThirdParty ? "text-amber-300" : "text-emerald-300"}`}>
                    {isNoSkill ? "Pre-skill / conversation" : `/${skill}`}
                  </span>
                  {isThirdParty && (
                    <span className="inline-flex items-center gap-0.5 px-1 py-px rounded border border-amber-500/25 bg-amber-500/10 text-amber-300 text-[9px] font-semibold flex-shrink-0">
                      <span aria-hidden="true">◆</span> 3rd Party
                    </span>
                  )}
                </span>
                <span className="flex items-baseline gap-2 flex-shrink-0">
                  <span className="text-[10px] text-zinc-500 tabular-nums">{pct}%</span>
                  <span className="text-xs text-zinc-200 tabular-nums font-mono"><LegacyCost>{fmtCost(g.cost)}</LegacyCost></span>
                </span>
              </div>
              {/* proportion bar */}
              <div className="h-1 rounded-full bg-zinc-800 overflow-hidden mb-1">
                <div
                  className={`h-full ${isNoSkill ? "bg-zinc-600" : isThirdParty ? "bg-amber-500/70" : "bg-emerald-500/70"}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="text-[10px] text-zinc-500 tabular-nums">{modelLine}</div>
            </div>
          );
        })}
      </div>

      <div className="px-4 py-2 border-t border-zinc-800/60 text-[10px] text-zinc-600 leading-snug">
        Attributed from native cost metrics, each mapped to the skill active at its timestamp.
        Sums to the session&rsquo;s true total — exact, not estimated.
      </div>
      </>
      )}
    </div>
  );
}
