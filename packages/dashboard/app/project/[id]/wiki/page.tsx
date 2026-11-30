import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { getProjectById } from "@/lib/queries";
import {
  isToolkitInstalled,
  wikiIndexExists,
  listProjectArtifacts,
} from "@/lib/project-wiki";
import { TabBar } from "@/components/project/tab-bar";
import { MemoryWhyPanel } from "@/components/knowledge/memory-why-panel";
import { WikiFrame } from "@/components/project/wiki-frame";
import { ArtifactIndex } from "@/components/project/artifact-index";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface WikiPageProps {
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

export default async function ProjectWikiPage({ params }: WikiPageProps) {
  const { id: rawId } = await params;
  // Slug project ids (owner/repo, #112) arrive percent-encoded in the URL.
  const id = decodeURIComponent(rawId);
  const project = await getProjectById(id);

  // Header always renders; only the body content varies.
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
        <span className="text-xs text-zinc-400">Wiki</span>
      </div>
      <h1 className="text-xl font-semibold text-zinc-100">{projectName}</h1>
      <TabBar id={id} active="wiki" />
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

  const projectName = project.name;
  const projectPath = project.path;

  const [toolkitInstalled, hasIndex, artifactGroups] = await Promise.all([
    isToolkitInstalled(projectPath),
    wikiIndexExists(projectPath),
    listProjectArtifacts(projectPath),
  ]);

  let body: React.ReactNode;
  if (hasIndex) {
    // Tier 1: toolkit-generated wiki — render the curated cross-referenced view.
    body = <WikiFrame src={`/api/project/${encodeURIComponent(id)}/wiki`} title={`${projectName} wiki`} />;
  } else {
    // Tier 2 / 3: structured fallback. The card explains state (toolkit installed
    // but index not generated, vs. toolkit not installed at all).
    body = <ArtifactIndex groups={artifactGroups} toolkitInstalled={toolkitInstalled} />;
  }

  return (
    <div className="p-6 space-y-6 animate-enter">
      {header(projectName)}
      {body}
      {/* Phase 1: org-memory why-panel on the knowledge page (hidden when memory is off) */}
      <MemoryWhyPanel scopeKey={id} task={`wiki:${id}`} />
    </div>
  );
}
