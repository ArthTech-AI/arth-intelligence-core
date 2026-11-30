export type StatusType = "active" | "idle" | "completed" | "error" | "offline";

interface StatusLightProps {
  status: StatusType;
  size?: "sm" | "md" | "lg";
}

const sizeMap = {
  sm: "h-2 w-2",
  md: "h-3 w-3",
  lg: "h-4 w-4",
};

const colorMap: Record<StatusType, { bg: string; pulse: boolean }> = {
  active: { bg: "bg-emerald-500", pulse: true },
  idle: { bg: "bg-amber-500", pulse: false },
  completed: { bg: "bg-indigo-400", pulse: false },
  error: { bg: "bg-red-500", pulse: true },
  offline: { bg: "bg-zinc-600", pulse: false },
};

export function StatusLight({ status, size = "md" }: StatusLightProps) {
  const config = colorMap[status];
  return (
    <span
      className={`inline-block rounded-full ${sizeMap[size]} ${config.bg} ${config.pulse ? "pulse-dot" : ""}`}
      title={status}
    />
  );
}
