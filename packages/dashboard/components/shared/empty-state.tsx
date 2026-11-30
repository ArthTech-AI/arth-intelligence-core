import { useId } from "react";

type EmptyVariant = "first-run" | "no-data" | "loading" | "team-feature";

interface EmptyStateProps {
  title?: string;
  hint?: string;
  variant?: EmptyVariant;
  /** team-feature only: what the feature is, e.g. "shared knowledge". */
  what?: string;
  /** team-feature only: 1-2 sentences describing it. No CTA, link or icon. */
  description?: string;
}

const SETUP_STEPS = [
  { step: "1", label: "Setup", command: "arth setup ." },
  { step: "2", label: "Run", command: "claude -p \"build feature\"" },
  { step: "3", label: "Record", command: "arth record all" },
];

export function EmptyState({
  title = "No data",
  hint = "Run `arth record all` to ingest data",
  variant = "no-data",
  what = "this view",
  description = "This view is available when Arth runs in team mode.",
}: EmptyStateProps) {
  const headingId = useId();
  if (variant === "team-feature") {
    return (
      <section
        aria-labelledby={headingId}
        className="flex flex-col items-center justify-center py-12 gap-2 text-center"
      >
        <h2 id={headingId} className="text-sm font-medium text-zinc-300">
          Team feature: {what}
        </h2>
        <p className="text-xs text-zinc-400 max-w-sm">{description}</p>
      </section>
    );
  }

  if (variant === "loading") {
    return (
      <div className="flex flex-col items-center justify-center py-12 gap-4">
        <div className="flex items-center gap-2">
          <span className="inline-block h-2 w-2 rounded-full bg-indigo-500/50 animate-pulse" />
          <span className="inline-block h-2 w-2 rounded-full bg-indigo-500/30 animate-pulse [animation-delay:200ms]" />
          <span className="inline-block h-2 w-2 rounded-full bg-indigo-500/10 animate-pulse [animation-delay:400ms]" />
        </div>
        <span className="text-xs text-zinc-500 uppercase tracking-wider">
          Loading
        </span>
      </div>
    );
  }

  if (variant === "first-run") {
    return (
      <div className="flex flex-col items-center justify-center py-10 gap-5">
        <span className="text-xs font-medium text-zinc-300 uppercase tracking-wider">
          Get Started
        </span>
        <div className="flex flex-col gap-3 w-full max-w-sm">
          {SETUP_STEPS.map((s) => (
            <div key={s.step} className="flex items-center gap-3">
              <span className="text-xs w-6 h-6 flex items-center justify-center border border-zinc-700 rounded-sm text-zinc-400 bg-zinc-800 flex-shrink-0">
                {s.step}
              </span>
              <div className="flex-1 min-w-0">
                <span className="text-[10px] text-zinc-500 uppercase">{s.label}</span>
                <p className="font-mono text-xs text-zinc-300 truncate">{s.command}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center py-12 gap-4">
      <div className="flex items-center gap-2">
        <span className="inline-block h-2 w-2 rounded-full bg-zinc-700" />
        <span className="inline-block h-2 w-2 rounded-full bg-zinc-800" />
        <span className="inline-block h-2 w-2 rounded-full bg-zinc-900" />
      </div>
      <span className="text-xs text-zinc-500 uppercase tracking-wider">
        {title}
      </span>
      <span className="font-mono text-xs text-zinc-500 text-center max-w-sm">
        {hint}
      </span>
    </div>
  );
}
