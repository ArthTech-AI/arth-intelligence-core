/**
 * /knowledge — the Knowledge lens index: projects that have calibrate/planning
 * outputs, newest-calibrated first. Click into a project for its current
 * knowledge, plans, and rescan history.
 *
 * Each project card shows:
 *   - Freshness badge (relative time; amber when stale > 14 days)
 *   - Content preview: counts by kind + top recent artifact titles
 *   - KG chip when graph data exists
 *   - CTA into the project knowledge page
 */

import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getKnowledgeProjects, type KnowledgeProjectSummary } from "@/lib/queries-knowledge";
import { LensHeader } from "@/components/shared/lens-header";
import { freshnessOf } from "@/lib/knowledge-freshness";
import { EmptyState as SharedEmptyState } from "@/components/shared/empty-state";
import { EDITION } from "@arth/ee-slots";

export const dynamic = "force-dynamic";

// ── project card ──────────────────────────────────────────────────────────────

function FreshnessBadge({ isoDate }: { isoDate: string | null }) {
  const { label, stale } = freshnessOf(isoDate);
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
        stale
          ? "bg-amber-900/40 text-amber-300 border border-amber-700/50"
          : "bg-emerald-900/30 text-emerald-400 border border-emerald-700/40"
      }`}
    >
      <span
        className={`inline-block h-1.5 w-1.5 rounded-full ${stale ? "bg-amber-400" : "bg-emerald-400"}`}
        aria-hidden="true"
      />
      {label}
    </span>
  );
}

function KgChip({ nodes, edges }: { nodes: number | null; edges: number | null }) {
  if (nodes == null || nodes === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-indigo-800/60 bg-indigo-950/50 px-2 py-0.5 text-[10px] text-indigo-300">
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <circle cx="2" cy="5" r="1.5" fill="currentColor" opacity="0.7" />
        <circle cx="8" cy="2" r="1.5" fill="currentColor" opacity="0.7" />
        <circle cx="8" cy="8" r="1.5" fill="currentColor" opacity="0.7" />
        <line x1="2" y1="5" x2="8" y2="2" stroke="currentColor" strokeWidth="0.8" opacity="0.5" />
        <line x1="2" y1="5" x2="8" y2="8" stroke="currentColor" strokeWidth="0.8" opacity="0.5" />
      </svg>
      {nodes} nodes{edges != null ? ` · ${edges} links` : ""}
    </span>
  );
}

function ProjectCard({ p }: { p: KnowledgeProjectSummary }) {
  return (
    <Link
      href={`/knowledge/${encodeURIComponent(p.projectId)}`}
      className="group flex flex-col gap-3 rounded-xl border border-neutral-800 bg-neutral-900/40 p-5 transition-colors hover:border-indigo-700/60 hover:bg-neutral-900/70"
    >
      {/* header row */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-base font-semibold text-neutral-100 group-hover:text-white">
            {p.name}
          </div>
          <div className="mt-0.5 text-[11px] text-neutral-500">{p.projectId}</div>
        </div>
        <FreshnessBadge isoDate={p.lastCalibratedAt} />
      </div>

      {/* counts row */}
      <div className="flex flex-wrap gap-2 text-xs">
        <span className="rounded-md border border-neutral-800 bg-neutral-900/60 px-2 py-1 text-neutral-300">
          <span className="font-semibold text-indigo-300">{p.calibrateCount}</span> calibrate{p.calibrateCount !== 1 ? "s" : ""}
        </span>
        <span className="rounded-md border border-neutral-800 bg-neutral-900/60 px-2 py-1 text-neutral-300">
          <span className="font-semibold text-emerald-300">{p.planCount}</span> plan{p.planCount !== 1 ? "s" : ""}
        </span>
        <KgChip nodes={p.graphNodes} edges={p.graphEdges} />
      </div>

      {/* recent artifacts */}
      {p.recentTitles.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10px] uppercase tracking-widest text-neutral-600">Recent</div>
          <ul className="space-y-0.5">
            {p.recentTitles.map((title) => (
              <li
                key={title}
                className="truncate text-xs text-neutral-400 before:mr-1.5 before:text-neutral-700 before:content-['▸']"
              >
                {title}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* CTA */}
      <div className="mt-auto text-[11px] font-medium text-indigo-400 group-hover:text-indigo-300 group-hover:underline">
        View knowledge →
      </div>
    </Link>
  );
}

// ── empty state ───────────────────────────────────────────────────────────────

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-4 rounded-xl border border-dashed border-neutral-800 bg-neutral-900/20 p-12 text-center">
      <div className="grid h-12 w-12 place-items-center rounded-full border border-neutral-700 bg-neutral-800/60 text-2xl">
        🧠
      </div>
      <div>
        <div className="text-sm font-semibold text-neutral-200">No knowledge yet</div>
        <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-neutral-500">
          Calibrate a repo so Arth can learn its architecture, conventions, and domain model. That knowledge
          powers smarter planning, better agents, and accurate tech-debt insights.
        </p>
      </div>
      <Link
        href="/cloud/new"
        className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-indigo-500 bg-indigo-600/80 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-500"
      >
        ☁ Calibrate a repo
      </Link>
    </div>
  );
}

// ── page ──────────────────────────────────────────────────────────────────────

export default async function KnowledgePage() {
  if (!orchestrateUiEnabled()) {
    return (
      <div className="p-8 text-sm text-neutral-400">
        The Knowledge lens is part of the Orchestrator (experimental). Enable it by running
        <code className="mx-1 rounded bg-neutral-800 px-1">/cloud-setup</code> (or
        <code className="mx-1 rounded bg-neutral-800 px-1">arth cloud-setup</code>).
      </div>
    );
  }

  let projects: Awaited<ReturnType<typeof getKnowledgeProjects>> = [];
  try {
    projects = await getKnowledgeProjects();
  } catch {
    // DB unavailable — show empty state rather than 500
  }

  return (
    <div className="p-6 space-y-6 animate-enter">
      <LensHeader
        group="Knowledge"
        title="Knowledge"
        subtitle="What Arth learned about your repos — calibrate & planning, organized by project."
      />

      {projects.length === 0 ? (
        EDITION.edition === "team" ? (
          <EmptyState />
        ) : (
          <SharedEmptyState
            variant="team-feature"
            what="project knowledge"
            description="No project knowledge is stored in this installation. Calibrating a repo to build it is available in the team edition."
          />
        )
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((p) => (
            <ProjectCard key={p.projectId} p={p} />
          ))}
        </div>
      )}
    </div>
  );
}
