interface ScoreRow {
  name: string;
  taskType: string;
  totalRuns: number;
  successCount: number;
  successRate: number;
  qualityScore?: number;
  avgCost?: number;
}

interface AgentScoreboardProps {
  title: string;
  glyph: string;
  rows: ScoreRow[];
}

function rateColor(rate: number): string {
  if (rate >= 0.7) return "text-emerald-400";
  if (rate >= 0.4) return "text-amber-400";
  return "text-red-400";
}

function rateBar(rate: number): string {
  if (rate >= 0.7) return "bg-emerald-500/30";
  if (rate >= 0.4) return "bg-amber-500/30";
  return "bg-red-500/30";
}

export function AgentScoreboard({ title, glyph, rows }: AgentScoreboardProps) {
  if (rows.length === 0) {
    return (
      <div className="border border-zinc-800 bg-zinc-900/30 rounded-sm p-4">
        <div className="flex items-center gap-2 mb-3">
          <span className="text-sm text-zinc-400">{glyph}</span>
          <span className="text-[10px] text-zinc-500 uppercase tracking-wider">{title}</span>
        </div>
        <p className="font-mono text-[10px] text-zinc-600">No data yet</p>
      </div>
    );
  }

  return (
    <div className="border border-zinc-800 bg-zinc-900/30 rounded-sm p-4">
      <div className="flex items-center gap-2 mb-3">
        <span className="text-sm text-zinc-400">{glyph}</span>
        <span className="text-[10px] text-zinc-500 uppercase tracking-wider">{title}</span>
        <span className="text-[10px] text-zinc-600 ml-auto">{rows.length} entries</span>
      </div>

      <div className="space-y-1">
        {/* Header */}
        <div className="grid grid-cols-12 gap-2 px-2 py-1">
          <span className="col-span-3 text-[10px] text-zinc-600 uppercase">Name</span>
          <span className="col-span-2 text-[10px] text-zinc-600 uppercase">Task</span>
          <span className="col-span-1 text-[10px] text-zinc-600 uppercase text-right">Runs</span>
          <span className="col-span-2 text-[10px] text-zinc-600 uppercase text-right">Success</span>
          <span className="col-span-4 text-[10px] text-zinc-600 uppercase">Rate</span>
        </div>

        {/* Rows */}
        {rows.slice(0, 10).map((row, i) => (
          <div
            key={`${row.name}-${row.taskType}-${i}`}
            className="grid grid-cols-12 gap-2 px-2 py-1.5 rounded-sm hover:bg-zinc-800/50 transition-colors"
          >
            <span className="col-span-3 font-mono text-[10px] text-zinc-300 truncate">
              {row.name}
            </span>
            <span className="col-span-2 font-mono text-[9px] text-zinc-500 truncate">
              {row.taskType}
            </span>
            <span className="col-span-1 font-mono text-[10px] text-zinc-500 text-right">
              {row.totalRuns}
            </span>
            <span className={`col-span-2 font-mono text-[10px] text-right ${rateColor(row.successRate)}`}>
              {row.successCount}/{row.totalRuns}
            </span>
            <div className="col-span-4 flex items-center gap-2">
              <div className="flex-1 h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full ${rateBar(row.successRate)}`}
                  style={{ width: `${Math.round(row.successRate * 100)}%` }}
                />
              </div>
              <span className={`font-mono text-[9px] ${rateColor(row.successRate)} w-8 text-right`}>
                {Math.round(row.successRate * 100)}%
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
