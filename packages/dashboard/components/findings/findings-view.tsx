/**
 * findings-view — renders a cloud run's FindingsDoc as a rich, visual
 * Knowledge page (NOT raw markdown):
 *   - calibrate → discovery hero (stat tiles) · tech-debt severity bars · interactive
 *     knowledge graph · agent cards · architecture/KB/insights/QA as formatted cards.
 *   - planning  → feature + feasibility + PRD cards + self-styled design HTML.
 *
 * Prose renders via the dependency-free <MarkdownLite>; structure (counts, debt,
 * graph, agents) renders as purpose-built visual components. Hallmark polish pass
 * is applied on top as the finishing step.
 */

import type {
  FindingsDoc,
  CalibrateFindings,
  PlanningFindings,
  FindingsSection,
} from "@arth/shared";
import { MarkdownLite } from "@/lib/md-lite";
import { KnowledgeGraphCanvas } from "@/components/cloud/knowledge-graph-canvas";
import { KnowledgeDigest } from "@/components/cloud/knowledge-digest";

// ── primitives ────────────────────────────────────────────────────────────────

function SectionCard({ section, open = false }: { section: FindingsSection; open?: boolean }) {
  // Collapsible (native <details> — no client JS): default closed so the page is a
  // scannable list of section headers, expanded on demand instead of a wall of text.
  const words = (section.markdown || "").trim().split(/\s+/).filter(Boolean).length;
  return (
    <details
      id={section.id}
      open={open}
      className="group rounded-lg border border-neutral-800 bg-neutral-900/40 overflow-hidden [&_summary::-webkit-details-marker]:hidden"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-2.5 text-sm font-semibold text-neutral-100 hover:bg-neutral-900/60 transition-colors">
        <span>{section.title}</span>
        <span className="flex items-center gap-2 text-[11px] font-normal text-neutral-500">
          {words > 0 && <span>{words} words</span>}
          <span className="transition-transform duration-150 group-open:rotate-90">▸</span>
        </span>
      </summary>
      <div className="border-t border-neutral-800 px-4 py-3">
        <MarkdownLite md={section.markdown || "—"} />
      </div>
    </details>
  );
}

function StatTile({ label, value, accent }: { label: string; value: string | number; accent?: string }) {
  // Plain stat cards — subtle background, no borders/lines (kept simple per design).
  return (
    <div className="rounded-lg bg-neutral-900/50 px-4 py-3">
      <div className={`text-2xl font-bold ${accent ?? "text-neutral-50"}`}>{value}</div>
      <div className="mt-0.5 text-[11px] uppercase tracking-wide text-neutral-500">{label}</div>
    </div>
  );
}

function Hero({ doc }: { doc: CalibrateFindings }) {
  const c = doc.counts;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
        <StatTile label="Graph nodes" value={c.graphNodes} accent="text-indigo-300" />
        <StatTile label="Knowledge files" value={c.knowledgeFiles} accent="text-cyan-300" />
        <StatTile label="Agents" value={c.agents} accent="text-emerald-300" />
        <StatTile label="Tech-debt findings" value={c.techDebtFindings} accent="text-amber-300" />
        <StatTile label="Profile sections" value={c.sections} />
        <StatTile label="Graph links" value={c.graphEdges} />
      </div>
    </div>
  );
}

function UpdateChip({ label, value, accent }: { label: string; value: string | number; accent?: string }) {
  return (
    <div className="rounded-lg bg-neutral-900/60 px-3 py-2">
      <div className={`text-sm font-semibold ${accent ?? "text-neutral-100"}`}>{value}</div>
      <div className="mt-0.5 text-[10px] uppercase tracking-wide text-neutral-500">{label}</div>
    </div>
  );
}

// "Latest update" — the most recent rescan's diff (what changed since the last
// calibration), in the same card aesthetic: tech-debt delta, KB size, dates.
function LatestUpdate({ doc }: { doc: CalibrateFindings }) {
  const s = doc.stats;
  const delta = doc.techDebt?.delta;
  if (!s?.lastCalibration && !s?.nextRescan && !delta && s?.totalEntries == null) return null;
  return (
    <section className="space-y-3 rounded-xl border border-neutral-800 bg-gradient-to-br from-neutral-900/60 to-transparent p-4">
      <div className="flex items-center gap-2">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
        <h3 className="text-[12px] font-semibold uppercase tracking-widest text-neutral-300">Latest update</h3>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {s?.lastCalibration && <UpdateChip label="Last calibrated" value={s.lastCalibration} />}
        {delta && (
          <UpdateChip
            label="Tech-debt change"
            value={`+${delta.new} new · ${delta.resolved} resolved`}
            accent={delta.new > delta.resolved ? "text-amber-300" : "text-emerald-300"}
          />
        )}
        {s?.totalEntries != null && <UpdateChip label="KB entries" value={s.totalEntries} accent="text-cyan-300" />}
        {s?.nextRescan && <UpdateChip label="Next rescan" value={s.nextRescan} />}
      </div>
    </section>
  );
}

function TechDebt({ td }: { td: NonNullable<CalibrateFindings["techDebt"]> }) {
  const { critical, important, suggestion } = td.findings;
  const total = Math.max(critical + important + suggestion, 1);
  const bar = (n: number, cls: string) => (
    <div className={`h-2.5 rounded-full ${cls}`} style={{ width: `${(n / total) * 100}%` }} />
  );
  return (
    <section className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-neutral-100">Tech debt</h3>
        {td.delta && <span className="text-[11px] text-neutral-500">+{td.delta.new} new · {td.delta.resolved} resolved</span>}
      </div>
      <div className="flex h-2.5 overflow-hidden rounded-full bg-neutral-800">
        {bar(critical, "bg-rose-500")}
        {bar(important, "bg-amber-500")}
        {bar(suggestion, "bg-sky-500")}
      </div>
      <div className="flex gap-4 text-xs">
        <span className="text-rose-300">● {critical} critical</span>
        <span className="text-amber-300">● {important} important</span>
        <span className="text-sky-300">● {suggestion} suggestion</span>
      </div>
      {td.dimensions.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {td.dimensions.map((d) => (
            <span key={d} className="rounded-full border border-neutral-700 px-2 py-0.5 text-[10px] text-neutral-400">{d}</span>
          ))}
        </div>
      )}
    </section>
  );
}

function AgentCard({ name, description }: { name: string; description: string | null }) {
  return (
    <div className="rounded-lg border border-neutral-800 bg-neutral-900/50 p-3">
      <div className="flex items-center gap-2">
        <span className="grid h-7 w-7 place-items-center rounded-md bg-emerald-900/40 text-emerald-300 text-xs font-bold">
          {name.slice(0, 2).toUpperCase()}
        </span>
        <span className="text-sm font-semibold text-neutral-100">{name}</span>
      </div>
      {description && <p className="mt-2 text-xs leading-relaxed text-neutral-400">{description}</p>}
    </div>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-3">
      <div className="text-[11px] uppercase tracking-widest text-neutral-500">{title}</div>
      {children}
    </div>
  );
}

// ── calibrate ───────────────────────────────────────────────────────────────

function CalibrateView({ doc, runId, showDigest }: { doc: CalibrateFindings; runId: string; showDigest: boolean }) {
  const knowledge = Object.entries(doc.knowledge).filter(([, v]) => Boolean(v)) as [string, string][];
  const labels: Record<string, string> = {
    conventions: "Conventions", patterns: "Patterns", domain: "Domain",
    vocabulary: "Vocabulary", decisions: "Decisions", bestPractices: "Best Practices", deployment: "Deployment",
  };
  return (
    <div className="space-y-8">
      {/* HERO */}
      <header className="space-y-4">
        <div className="text-[11px] uppercase tracking-widest text-indigo-400">Knowledge · Calibration</div>
        <h1 className="text-3xl font-bold text-neutral-50">{doc.projectName ?? "Repository"}</h1>
        {/* LLM "what we found" digest — the wow, generated at run-end (haiku).
            (Raw doc.summary intentionally dropped: the digest is the summary now, and
            the calibrate-emitted summary can contain ASCII box-drawing junk.) */}
        {/* The digest endpoint is a team (ee) route: core never renders or fetches it. */}
        {showDigest && <KnowledgeDigest runId={runId} />}
        <Hero doc={doc} />
      </header>

      {/* Latest update — what changed in the most recent rescan */}
      <LatestUpdate doc={doc} />

      {/* KEY FINDINGS — tech debt + graph featured before the prose */}
      {doc.techDebt && <TechDebt td={doc.techDebt} />}

      {doc.graph && doc.graph.nodes.length > 0 && (
        <Block title="Knowledge graph — click a container to drill into its nodes">
          <KnowledgeGraphCanvas graph={doc.graph} />
        </Block>
      )}

      {doc.sections.length > 0 && (
        <Block title="Architecture & profile">
          {/* jump-nav: scannable index → click to jump to a section */}
          <div className="flex flex-wrap gap-1.5">
            {doc.sections.map((s) => (
              <a
                key={s.id}
                href={`#${s.id}`}
                className="rounded-full border border-neutral-700 bg-neutral-900/60 px-2.5 py-1 text-[11px] text-neutral-300 hover:border-indigo-500/60 hover:text-indigo-200 transition-colors"
              >
                {s.title}
              </a>
            ))}
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {doc.sections.map((s, i) => <SectionCard key={s.id} section={s} open={i === 0} />)}
          </div>
        </Block>
      )}

      {doc.agents.length > 0 && (
        <Block title={`Agents tuned for this repo (${doc.agents.length})`}>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {doc.agents.map((a) => <AgentCard key={a.name} name={a.name} description={a.description} />)}
          </div>
        </Block>
      )}

      {knowledge.length > 0 && (
        <Block title="Knowledge base">
          <div className="grid gap-3 md:grid-cols-2">
            {knowledge.map(([k, v]) => <SectionCard key={k} section={{ id: k, title: labels[k] ?? k, markdown: v }} />)}
          </div>
        </Block>
      )}

      {doc.insights.length > 0 && (
        <Block title="Insights">
          <div className="grid gap-3 md:grid-cols-2">
            {doc.insights.map((s) => <SectionCard key={s.id} section={s} />)}
          </div>
        </Block>
      )}

      {doc.qaKnowledge.length > 0 && (
        <Block title="Quality insights">
          <div className="grid gap-3 md:grid-cols-2">
            {doc.qaKnowledge.map((s) => <SectionCard key={s.id} section={s} />)}
          </div>
        </Block>
      )}

      {doc.externalSources && (
        <Block title="External sources">
          <SectionCard section={{ id: "external", title: "External knowledge", markdown: doc.externalSources }} />
        </Block>
      )}
    </div>
  );
}

// ── planning ──────────────────────────────────────────────────────────────────

function FeasibilityBadge({ value }: { value: PlanningFindings["feasibility"] }) {
  if (!value) return null;
  const cls =
    value === "GREEN" ? "bg-emerald-900/50 text-emerald-300 border-emerald-700"
    : value === "YELLOW" ? "bg-amber-900/50 text-amber-300 border-amber-700"
    : "bg-rose-900/50 text-rose-300 border-rose-700";
  return <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${cls}`}>Feasibility: {value}</span>;
}

function PlanningView({ doc, runId, showDigest }: { doc: PlanningFindings; runId: string; showDigest: boolean }) {
  return (
    <div className="space-y-6">
      <header className="space-y-3">
        <div className="text-[11px] uppercase tracking-widest text-indigo-400">Knowledge · Planning</div>
        <h1 className="text-2xl font-bold text-neutral-50">{doc.feature ?? "Feature"}</h1>
        <FeasibilityBadge value={doc.feasibility} />
        {/* LLM "what we found" digest — plan summary + key points (haiku, run-end) */}
        {showDigest && <KnowledgeDigest runId={runId} kind="planning" />}
      </header>
      <div className="grid gap-3 md:grid-cols-2">
        {doc.sections.map((s) => <SectionCard key={s.id} section={s} />)}
      </div>
      {doc.designHtml && (
        <Block title="Design spec">
          <div className="rounded-lg border border-neutral-800 overflow-hidden bg-white">
            <iframe title="Design spec" sandbox="" srcDoc={doc.designHtml} className="w-full h-[80vh] border-0" />
          </div>
        </Block>
      )}
    </div>
  );
}

/**
 * `showDigest` renders the LLM digest panel, which is backed by a team (ee) endpoint
 * (/api/cloud-runs/:id/digest). Core callers leave it off, so core never fetches it.
 * (A prop rather than an `@arth/ee-slots` import: the team recap, a client component,
 * imports this file and must not pull the server-side slots module into the client.)
 */
export function CloudFindingsView({ doc, runId, showDigest = false }: { doc: FindingsDoc; runId: string; showDigest?: boolean }) {
  return doc.kind === "cloud-calibrate"
    ? <CalibrateView doc={doc} runId={runId} showDigest={showDigest} />
    : <PlanningView doc={doc} runId={runId} showDigest={showDigest} />;
}

// ── skeleton ──────────────────────────────────────────────────────────────────

/**
 * CloudFindingsViewSkeleton — placeholder rendered while findings are loading.
 * Use inside a <Suspense fallback={…}> or as an interim state in the parent page.
 *
 * Matches the visual structure of the Calibrate view:
 *   - Header label + title shimmer
 *   - 6-tile stat grid
 *   - Two section card placeholders
 */
export function CloudFindingsViewSkeleton() {
  return (
    <div className="space-y-8 animate-pulse" aria-label="Loading knowledge findings…" aria-busy="true">
      {/* header */}
      <header className="space-y-3">
        <div className="h-3 w-28 rounded bg-indigo-900/40" />
        <div className="h-8 w-56 rounded bg-neutral-800/60" />
        <div className="h-4 w-80 rounded bg-neutral-800/40" />
        {/* stat tiles */}
        <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="rounded-lg bg-neutral-900/50 px-4 py-3 space-y-2">
              <div className="h-6 w-8 rounded bg-neutral-700/50" />
              <div className="h-2.5 w-16 rounded bg-neutral-800/60" />
            </div>
          ))}
        </div>
      </header>
      {/* section cards */}
      {[0, 1].map((i) => (
        <div key={i} className="rounded-lg border border-neutral-800 bg-neutral-900/40 overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2.5">
            <div className="h-4 w-32 rounded bg-neutral-700/50" />
            <div className="h-3 w-12 rounded bg-neutral-800/40" />
          </div>
          <div className="border-t border-neutral-800 px-4 py-3 space-y-2">
            <div className="h-3 w-full rounded bg-neutral-800/40" />
            <div className="h-3 w-4/5 rounded bg-neutral-800/40" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * CloudFindingsError — error state to render when findings can't be loaded.
 * Keeps the page functional and gives clear guidance.
 */
export function CloudFindingsError({ message }: { message?: string }) {
  return (
    <div className="rounded-lg border border-rose-900/50 bg-rose-950/20 p-6 text-sm text-rose-300 space-y-2">
      <div className="font-semibold">Could not load findings</div>
      <p className="text-rose-400/80 text-xs">
        {message ?? "An error occurred while fetching the knowledge findings for this run."}
      </p>
    </div>
  );
}
