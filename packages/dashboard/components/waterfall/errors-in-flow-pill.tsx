/**
 * ErrorsInFlowPill — small amber pill showing error count within a trace.
 *
 * Renders nothing when errorCount is 0. Independent of `outcome` — a
 * Completed trace can have N errors during flow (tool failures the user
 * recovered from). That's the key distinction from the old broken model.
 */

interface ErrorsInFlowPillProps {
  errorCount: number;
}

export function ErrorsInFlowPill({ errorCount }: ErrorsInFlowPillProps) {
  if (errorCount <= 0) return null;

  const label =
    errorCount === 1
      ? "1 error during flow"
      : `${errorCount} errors during flow`;

  return (
    <span
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-[10px] font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20"
      title={label}
      aria-label={label}
      data-testid="errors-in-flow-pill"
    >
      <span aria-hidden="true">·</span>
      {label}
    </span>
  );
}
