/**
 * /project/[id]/calibrate — Calibrate tab page.
 *
 * Read-only preview of the project's calibration state:
 * - .claude/project-profile.md
 * - .claude/knowledge/shared/conventions.md
 * - .claude/knowledge/shared/patterns.md
 * - .claude/knowledge/shared/domain.md
 * - .claude/knowledge/shared/vocabulary.md
 *
 * This is NOT an orchestrator run. It shows what /calibrate has already generated.
 * "Run /calibrate now" copies the command for the user's CC session.
 */

import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getProjectById } from "@/lib/queries";
import { getProjectCalibration } from "@/lib/queries-calibrate";
import { TabBar } from "@/components/project/tab-bar";
import { MemoryWhyPanel } from "@/components/knowledge/memory-why-panel";
import { CalibrateView } from "@/components/project/calibrate-view";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface CalibratePageProps {
  params: Promise<{ id: string }>;
}

function ProjectMissingCard({ id }: { id: string }) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-6 space-y-3">
      <p className="text-sm font-medium text-zinc-200">Project not found</p>
      <p className="text-xs text-zinc-500 leading-relaxed">
        No project with id <code className="font-mono text-zinc-400">{id}</code>. Open the{" "}
        <Link href="/" className="text-indigo-400 hover:text-indigo-300">
          {orchestrateUiEnabled() ? "Observability" : "Hub"}
        </Link>{" "}
        to pick a project.
      </p>
    </div>
  );
}

export default async function ProjectCalibratePage({ params }: CalibratePageProps) {
  const { id: rawId } = await params;
  // Slug project ids (owner/repo, #112) arrive percent-encoded in the URL.
  const id = decodeURIComponent(rawId);
  const project = await getProjectById(id);

  const header = (projectName: string) => (
    <div>
      <div className="flex items-center gap-2 mb-2">
        <Link
          href="/"
          className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
        >
          {orchestrateUiEnabled() ? "Observability" : "Hub"}
        </Link>
        <span className="text-xs text-zinc-700">/</span>
        <Link
          href={`/project/${encodeURIComponent(id)}`}
          className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
        >
          {projectName}
        </Link>
        <span className="text-xs text-zinc-700">/</span>
        <span className="text-xs text-zinc-400">Calibrate</span>
      </div>
      <h1 className="text-xl font-semibold text-zinc-100">{projectName}</h1>
      <TabBar id={id} active="calibrate" />
    </div>
  );

  if (!project) {
    return (
      <div className="p-6 space-y-6 animate-enter">
        {header(id)}
        <ProjectMissingCard id={id} />
      </div>
    );
  }

  const calibration = await getProjectCalibration(project.path);

  return (
    <div className="p-6 space-y-6 animate-enter">
      {header(project.name)}
      <CalibrateView calibration={calibration} />
      {/* Phase 1: org-memory why-panel alongside the findings (hidden when memory is off) */}
      <MemoryWhyPanel scopeKey={id} task={`calibrate:${id}`} />
    </div>
  );
}
