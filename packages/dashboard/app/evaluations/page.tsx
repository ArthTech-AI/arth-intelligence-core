import Link from "next/link";
import { getEvaluationReport, listEvaluationProjects, listEvaluationRuns } from "@/lib/queries-evaluations";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface PageProps { searchParams: Promise<{ project?: string; evaluation?: string; comparison?: string }> }

const money = (value: number | null) => value === null ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
const percent = (value: number | null) => value === null ? "—" : `${Math.round(value * 100)}%`;

export default async function EvaluationsPage({ searchParams }: PageProps) {
  const params = await searchParams;
  let projects: Array<{ id: string; name: string }> = [];
  let runs: string[] = [];
  let report: Awaited<ReturnType<typeof getEvaluationReport>> | null = null;
  try {
    projects = await listEvaluationProjects();
    if (params.project) runs = await listEvaluationRuns(params.project);
    if (params.project && params.evaluation) {
      report = await getEvaluationReport(params.project, params.evaluation, params.comparison);
    }
  } catch {
    // Render a useful empty shell when the DB/migration is not available yet.
  }

  return <div className="p-6 space-y-6 animate-enter">
    <div className="space-y-1">
      <h1 className="text-xl font-semibold text-zinc-100">Evaluation Evidence</h1>
      <p className="text-sm text-zinc-500">Verified workflow outcomes, cost, and duration—never a leaderboard without evidence context.</p>
    </div>

    <form className="flex flex-wrap items-end gap-3 rounded-lg border border-zinc-800 bg-zinc-900/50 p-4" method="get">
      <label className="grid gap-1 text-xs text-zinc-400">Project
        <select name="project" defaultValue={params.project ?? ""} className="min-w-56 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-100">
          <option value="">Select a project</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-xs text-zinc-400">Evaluation run
        <select name="evaluation" defaultValue={params.evaluation ?? ""} className="min-w-72 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-100">
          <option value="">Select a completed import</option>
          {runs.map((run) => <option key={run} value={run}>{run}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-xs text-zinc-400">Compare with (optional)
        <select name="comparison" defaultValue={params.comparison ?? ""} className="min-w-72 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-100">
          <option value="">No comparison</option>
          {runs.filter((run) => run !== params.evaluation).map((run) => <option key={run} value={run}>{run}</option>)}
        </select>
      </label>
      <button className="rounded bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500" type="submit">View report</button>
    </form>

    {!params.project ? <EmptyState /> : !params.evaluation ? <p className="text-sm text-zinc-500">Choose an imported evaluation run to view its evidence report.</p> : !report || report.attempts === 0 ? <p className="text-sm text-zinc-500">No valid evidence was found for this project and evaluation run.</p> : <>
      {report.evidence.warning ? <div className="rounded-lg border border-amber-800/70 bg-amber-950/30 p-4 text-sm text-amber-200"><strong>Evidence status: informational.</strong> {report.evidence.warning}</div> : <div className="rounded-lg border border-emerald-800/70 bg-emerald-950/30 p-4 text-sm text-emerald-200"><strong>Evidence status: recommendation-eligible.</strong> Outcome-backed volume meets the reporting threshold; Router policy controls still apply independently.</div>}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Attempts" value={String(report.evidence.attempts)} />
        <Metric label="Verified" value={String(report.evidence.verifiedAttempts)} />
        <Metric label="Real outcomes linked" value={String(report.outcomes.attached)} />
        <Metric label="Outcome-backed" value={String(report.evidence.outcomeBackedAttempts)} />
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Production delivery evidence</p>
        {report.outcomes.attached === 0
          ? <p className="mt-2 text-sm text-zinc-400">No real delivery outcomes are linked yet. Curated evaluation results remain informational until marker-backed PR outcomes arrive.</p>
          : <div className="mt-3 flex flex-wrap gap-2">{Object.entries(report.outcomes.by_status).sort(([a], [b]) => a.localeCompare(b)).map(([status, count]) => <span key={status} className="rounded-full border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-300">{status.replace(/_/g, " ")}: <strong className="text-zinc-100">{count}</strong></span>)}</div>}
      </div>
      <div className="overflow-x-auto rounded-lg border border-zinc-800">
        <table className="w-full text-left text-sm"><thead className="bg-zinc-900 text-xs uppercase text-zinc-500"><tr><th className="px-4 py-3">Comparison arm</th><th className="px-4 py-3">Verified pass rate</th><th className="px-4 py-3">Cost / verified pass</th><th className="px-4 py-3">Median duration</th></tr></thead>
          <tbody>{report.arms.map((arm) => <tr key={arm.comparisonArm} className="border-t border-zinc-800 text-zinc-300"><td className="px-4 py-3 font-mono text-xs">{arm.comparisonArm}</td><td className="px-4 py-3">{percent(arm.passRate)} <span className="text-zinc-600">({arm.passes}/{arm.verifiedAttempts})</span></td><td className="px-4 py-3">{money(arm.costPerVerifiedPassUsd)}</td><td className="px-4 py-3">{arm.medianWallClockMs === null ? "—" : `${(arm.medianWallClockMs / 1000).toFixed(1)}s`}</td></tr>)}</tbody>
        </table>
      </div>
    </>}
  </div>;
}

function Metric({ label, value }: { label: string; value: string }) { return <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4"><p className="text-xs text-zinc-500">{label}</p><p className="mt-1 text-xl font-semibold text-zinc-100">{value}</p></div>; }
function EmptyState() { return <div className="rounded-lg border border-dashed border-zinc-700 p-8 text-sm text-zinc-500">No evaluation project selected. Import a Toolkit <code>attempts.jsonl</code> stream, then choose its project and run above. <Link className="text-indigo-400 hover:text-indigo-300" href="/experiments"> Existing telemetry experiments remain available here.</Link></div>; }
