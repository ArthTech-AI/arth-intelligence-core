/**
 * LensHeader — the uniform page header for every top-level lens page (Orchestrator/
 * Runs, Knowledge, Observability, Experiments). Mirrors the left-nav structure:
 * `group` = the nav group label (eyebrow), `title` = the nav item name, `subtitle` =
 * a one-line description. Used so clicking any nav item lands on a consistently-styled
 * page header instead of the ad-hoc per-page headings we had before.
 */

export function LensHeader({
  group,
  title,
  subtitle,
  action,
}: {
  group?: string;
  title: string;
  subtitle?: string;
  /** optional right-aligned action (e.g. a "+ New run" button) */
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="space-y-1">
        {group && (
          <div className="text-[11px] font-medium uppercase tracking-widest text-indigo-400">{group}</div>
        )}
        <h1 className="text-2xl font-bold text-zinc-100">{title}</h1>
        {subtitle && <p className="text-xs text-zinc-500">{subtitle}</p>}
      </div>
      {action && <div className="flex-shrink-0">{action}</div>}
    </div>
  );
}
