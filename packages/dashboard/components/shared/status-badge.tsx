/**
 * StatusBadge — shared session/run status badge component.
 *
 * C13: single variant map so all status colours are defined in one place.
 *
 * Variant map:
 *   completed → emerald
 *   failed / errored → red
 *   active / live → emerald pulse (matches the live-session dot everywhere else)
 *   running → indigo pulse (matches RUN_STATUS_COLOR in runs/run-tokens.ts)
 *   everything else → zinc (neutral)
 */

export type StatusVariant =
  | "active"
  | "live"
  | "completed"
  | "failed"
  | "errored"
  | "running"
  | "neutral";

interface StatusBadgeProps {
  status: StatusVariant | string;
  label?: string;
  className?: string;
}

const VARIANT_STYLES: Record<StatusVariant, { wrapper: string; dot: string; text: string }> = {
  completed: {
    wrapper: "bg-emerald-500/10 border-emerald-500/20",
    dot: "bg-emerald-400",
    text: "text-emerald-400",
  },
  failed: {
    wrapper: "bg-red-500/10 border-red-500/20",
    dot: "bg-red-400",
    text: "text-red-400",
  },
  errored: {
    wrapper: "bg-red-500/10 border-red-500/20",
    dot: "bg-red-400",
    text: "text-red-400",
  },
  active: {
    wrapper: "bg-emerald-500/10 border-emerald-500/20",
    dot: "bg-emerald-400 animate-pulse",
    text: "text-emerald-400",
  },
  live: {
    wrapper: "bg-emerald-500/10 border-emerald-500/20",
    dot: "bg-emerald-400 animate-pulse",
    text: "text-emerald-400",
  },
  running: {
    wrapper: "bg-indigo-500/10 border-indigo-500/20",
    dot: "bg-indigo-400 animate-pulse",
    text: "text-indigo-400",
  },
  neutral: {
    wrapper: "bg-zinc-800 border-zinc-700",
    dot: "bg-zinc-500",
    text: "text-zinc-400",
  },
};

function toVariant(status: string): StatusVariant {
  if (status in VARIANT_STYLES) return status as StatusVariant;
  return "neutral";
}

export function StatusBadge({ status, label, className = "" }: StatusBadgeProps) {
  const variant = toVariant(status);
  const styles = VARIANT_STYLES[variant];
  const displayLabel = label ?? status;

  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-sm border text-[10px] font-medium uppercase tracking-wider ${styles.wrapper} ${styles.text} ${className}`}
    >
      <span className={`inline-block h-1.5 w-1.5 rounded-full ${styles.dot}`} aria-hidden="true" />
      {displayLabel}
    </span>
  );
}
