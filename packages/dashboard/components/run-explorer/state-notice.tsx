import type { ReactNode } from "react";

// StateNotice: one consistent surface for every degraded / empty state in the
// run explorer. Text is zinc-400 or lighter on the dark surface (AA contrast).

export type NoticeTone = "info" | "warn" | "error";

const TONE: Record<NoticeTone, string> = {
  info: "border-zinc-800 bg-zinc-900/60 text-zinc-300",
  warn: "border-amber-500/30 bg-amber-500/5 text-amber-200",
  error: "border-rose-500/30 bg-rose-500/5 text-rose-200",
};

const ICON: Record<NoticeTone, string> = { info: "ℹ", warn: "⚠", error: "✕" };

export function StateNotice({
  tone = "info",
  title,
  children,
  testId,
}: {
  tone?: NoticeTone;
  title: string;
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`rounded-md border px-3 py-2 text-xs ${TONE[tone]}`}
      data-testid={testId}
    >
      <p className="font-medium">
        <span aria-hidden="true" className="mr-1.5">
          {ICON[tone]}
        </span>
        {title}
      </p>
      {children && <div className="mt-1 text-zinc-400">{children}</div>}
    </div>
  );
}
