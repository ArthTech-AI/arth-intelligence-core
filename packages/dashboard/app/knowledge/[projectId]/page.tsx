/**
 * /knowledge/[projectId] — a project's knowledge, split into two top-level sections
 * (tabs), so Planning is its OWN section, not subtext under Calibrate:
 *   - Calibrate tab = latest calibrate (rich CloudFindingsView) + rescan history
 *   - Planning tab  = the selected/latest plan (rich CloudFindingsView) + a switcher
 *     listing every plan grouped by feature
 * Tab + selected plan are URL-driven (?tab=, ?run=) so it stays a server component.
 */

import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getProjectKnowledge, type KnowledgeRunRef } from "@/lib/queries-knowledge";
import { getCloudFindings, getFeasibilityByRun } from "@/lib/queries-findings";
import { CloudFindingsView } from "@/components/findings/findings-view";
import { LiveRunIndicator } from "@/components/knowledge/live-run-indicator";
import { EmptyState } from "@/components/shared/empty-state";
import { EDITION } from "@arth/ee-slots";

export const dynamic = "force-dynamic";

function TabLink({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      className={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold transition-colors ${
        active
          ? "border-indigo-500 text-neutral-50"
          : "border-transparent text-neutral-500 hover:text-neutral-300"
      }`}
    >
      {children}
    </Link>
  );
}

function RunRow({ r, href, active }: { r: KnowledgeRunRef; href?: string; active?: boolean }) {
  // No nesting: the plan-select link (href) goes on the label; "run →" is a sibling
  // link — never an <a> inside an <a> (which caused a hydration error).
  return (
    <div
      className={`flex items-center justify-between rounded-md border px-3 py-2 text-xs transition-colors ${
        active
          ? "border-indigo-500/60 bg-indigo-950/30"
          : "border-neutral-800 bg-neutral-900/40 hover:border-neutral-700"
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className={`rounded px-1.5 py-0.5 font-medium ${r.kind === "cloud-calibrate" ? "bg-indigo-900/50 text-indigo-300" : "bg-emerald-900/50 text-emerald-300"}`}>
          {r.kind === "cloud-calibrate" ? "calibrate" : "plan"}
        </span>
        {href ? (
          <Link href={href} className="truncate text-neutral-300 hover:text-neutral-100">{r.feature ?? r.goal}</Link>
        ) : (
          <span className="truncate text-neutral-300">{r.feature ?? r.goal}</span>
        )}
      </div>
      <div className="flex flex-shrink-0 items-center gap-3 text-neutral-500">
        <span>{r.createdAt.slice(0, 10)}</span>
        <Link href={`/runs/${r.runId}`} className="text-indigo-400 hover:underline">run →</Link>
      </div>
    </div>
  );
}

export default async function ProjectKnowledgePage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ tab?: string; run?: string }>;
}) {
  const { projectId } = await params;
  const sp = await searchParams;
  if (!orchestrateUiEnabled()) {
    return <div className="p-8 text-sm text-neutral-400">Knowledge lens disabled — run <code className="rounded bg-neutral-800 px-1">/cloud-setup</code> (or <code className="rounded bg-neutral-800 px-1">arth cloud-setup</code>) to enable the Orchestrator.</div>;
  }

  const k = await getProjectKnowledge(projectId);
  const tab = sp.tab === "planning" ? "planning" : "calibrate";
  const base = `/knowledge/${encodeURIComponent(projectId)}`;

  // Planning tab: resolve the selected plan (?run= or latest) + fetch its findings.
  const allPlans = k.plansByFeature.flatMap((g) => g.runs);
  const selectedPlan =
    tab === "planning" && allPlans.length
      ? (sp.run ? allPlans.find((r) => r.runId === sp.run) : null) ?? allPlans[0]
      : null;
  // Core edition: the Calibrate/Planning tabs show in the nav only when stored data
  // exists for the project, or when the tab was requested by URL. Team: always (unchanged).
  const isTeam = EDITION.edition === "team";
  const showCalibrateTab = isTeam || Boolean(k.currentCalibrate) || k.rescans.length > 0 || sp.tab === "calibrate";
  const showPlanningTab = isTeam || allPlans.length > 0 || sp.tab === "planning";
  const planFindings = selectedPlan ? await getCloudFindings(selectedPlan.runId) : null;

  // Planning overview (no LLM): features planned + feasibility breakdown across the
  // latest plan of each feature.
  let planOverview: { features: number; total: number; green: number; yellow: number; red: number } | null = null;
  if (tab === "planning" && allPlans.length) {
    // Only `kind` + `feasibility` are needed here — fetch just those in ONE query
    // instead of N full ~200 kB findings docs (the planning-overview latency, #181).
    const runIds = k.plansByFeature.map((g) => g.runs[0]!.runId);
    const feasByRun = await getFeasibilityByRun(runIds);
    const feas = runIds.map((id) => {
      const r = feasByRun.get(id);
      return r && r.kind !== "cloud-calibrate" ? r.feasibility : null;
    });
    planOverview = {
      features: k.plansByFeature.length,
      total: allPlans.length,
      green: feas.filter((x) => x === "GREEN").length,
      yellow: feas.filter((x) => x === "YELLOW").length,
      red: feas.filter((x) => x === "RED").length,
    };
  }

  return (
    <div className="mx-auto max-w-6xl p-8 space-y-8">
      <header className="flex items-center justify-between gap-4">
        <div>
          <Link href="/knowledge" className="text-[11px] uppercase tracking-widest text-indigo-400 hover:underline">← Knowledge</Link>
          <h1 className="mt-1 text-2xl font-bold text-neutral-50">{k.name}</h1>
        </div>
        <div className="flex flex-shrink-0 items-center gap-3">
          {/* Client component: subscribes to SSE and refreshes page on run events */}
          <LiveRunIndicator projectId={projectId} />
          {isTeam && (
            <Link
              href={`/cloud/new?kind=${tab === "planning" ? "cloud-planning" : "cloud-calibrate"}&project=${encodeURIComponent(projectId)}`}
              className="rounded-sm border border-indigo-500 bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
            >
              + New {tab === "planning" ? "plan" : "calibrate"}
            </Link>
          )}
        </div>
      </header>

      {/* Two top-level sections */}
      {(showCalibrateTab || showPlanningTab) && (
      <nav className="flex gap-1 border-b border-neutral-800">
        {showCalibrateTab && <TabLink href={`${base}?tab=calibrate`} active={tab === "calibrate"}>Calibrate</TabLink>}
        {showPlanningTab && (
          <TabLink href={`${base}?tab=planning`} active={tab === "planning"}>
            Planning{allPlans.length > 0 ? ` (${allPlans.length})` : ""}
          </TabLink>
        )}
      </nav>
      )}

      {/* ── Calibrate section ───────────────────────────────────────────── */}
      {tab === "calibrate" && (
        <div className="space-y-8">
          {k.currentCalibrate?.findings ? (
            <CloudFindingsView doc={k.currentCalibrate.findings} runId={k.currentCalibrate.run.runId} showDigest={isTeam} />
          ) : isTeam ? (
            <div className="rounded-lg border border-dashed border-neutral-800 p-8 text-center text-sm text-neutral-500">
              No calibrate findings yet for this project.
            </div>
          ) : (
            <EmptyState
              variant="team-feature"
              what="calibrate knowledge"
              description="No calibrate findings are stored for this project in this installation. Calibrating a repo is available in the team edition."
            />
          )}

          {k.rescans.length > 0 && (
            <section className="space-y-3">
              <div className="text-[11px] uppercase tracking-widest text-neutral-500">Rescan history ({k.rescans.length})</div>
              <div className="space-y-1">{k.rescans.map((r) => <RunRow key={r.runId} r={r} />)}</div>
            </section>
          )}
        </div>
      )}

      {/* ── Planning section ────────────────────────────────────────────── */}
      {tab === "planning" && (
        <div className="space-y-8">
          {allPlans.length === 0 ? (
            isTeam ? (
              <div className="rounded-lg border border-dashed border-neutral-800 p-8 text-center text-sm text-neutral-500">
                No planning runs yet for this project.
              </div>
            ) : (
              <EmptyState
                variant="team-feature"
                what="planning knowledge"
                description="No planning runs are stored for this project in this installation. Planning a feature from a repo is available in the team edition."
              />
            )
          ) : (
            <>
              {/* selected plan, rendered rich */}
              {planFindings ? (
                <CloudFindingsView doc={planFindings} runId={selectedPlan!.runId} showDigest={isTeam} />
              ) : (
                <div className="rounded-lg border border-dashed border-neutral-800 p-8 text-center text-sm text-neutral-500">
                  This plan has no parsed findings.
                </div>
              )}

              {/* plan switcher — every plan, grouped by feature */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <div className="text-[11px] uppercase tracking-widest text-neutral-500">All plans</div>
                  {planOverview && (
                    <span className="text-xs text-neutral-400">
                      <span className="font-semibold text-neutral-200">{planOverview.features} feature{planOverview.features !== 1 ? "s" : ""} planned</span>
                      {" · "}{planOverview.total} run{planOverview.total !== 1 ? "s" : ""}
                      {planOverview.green > 0 && <> · <span className="text-emerald-300">{planOverview.green} GREEN</span></>}
                      {planOverview.yellow > 0 && <> · <span className="text-amber-300">{planOverview.yellow} YELLOW</span></>}
                      {planOverview.red > 0 && <> · <span className="text-rose-300">{planOverview.red} RED</span></>}
                    </span>
                  )}
                </div>
                {k.plansByFeature.map((g) => (
                  <div key={g.feature} className="space-y-1.5">
                    <div className="text-sm font-semibold text-neutral-200">{g.feature}</div>
                    <div className="space-y-1">
                      {g.runs.map((r) => (
                        <RunRow
                          key={r.runId}
                          r={r}
                          href={`${base}?tab=planning&run=${encodeURIComponent(r.runId)}`}
                          active={selectedPlan?.runId === r.runId}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </section>
            </>
          )}
        </div>
      )}
    </div>
  );
}
