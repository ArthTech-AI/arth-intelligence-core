type StatColor = "cyan" | "green" | "yellow" | "magenta" | "orange" | "red";

interface StatDelta {
  value: number;
  direction: "up" | "down";
}

interface StatBoxProps {
  label: string;
  value: string;
  color?: StatColor;
  delta?: StatDelta;
}

const colorMap: Record<StatColor, string> = {
  cyan: "text-indigo-400",
  green: "text-emerald-400",
  yellow: "text-amber-400",
  magenta: "text-violet-400",
  orange: "text-orange-400",
  red: "text-red-400",
};

export function StatBox({ label, value, color = "cyan", delta }: StatBoxProps) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm px-4 py-3 flex flex-col gap-1.5 min-w-[140px]">
      <span className="text-[9px] text-zinc-500 uppercase tracking-widest font-medium truncate">
        {label}
      </span>
      <span className={`text-xl font-semibold leading-none tabular-nums ${colorMap[color]}`}>
        {value}
      </span>
      {delta && (
        <span className={`font-mono text-[10px] mt-1.5 ${delta.direction === "up" ? "text-emerald-400" : "text-red-400"}`}>
          {delta.direction === "up" ? "\u25B2" : "\u25BC"} {Math.abs(delta.value)}%
        </span>
      )}
    </div>
  );
}
