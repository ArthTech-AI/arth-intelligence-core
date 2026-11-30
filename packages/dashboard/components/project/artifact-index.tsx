import type { WikiArtifactGroup } from "@/lib/project-wiki";

interface ArtifactIndexProps {
  groups: WikiArtifactGroup[];
  toolkitInstalled: boolean;
}

function formatRelative(modifiedAt: number): string {
  const now = Date.now();
  const ms = Math.max(0, now - modifiedAt);
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const month = Math.floor(day / 30);
  if (month < 12) return `${month}mo ago`;
  return `${Math.floor(month / 12)}y ago`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function ArtifactIndex({ groups, toolkitInstalled }: ArtifactIndexProps) {
  const totalCount = groups.reduce((sum, g) => sum + g.artifacts.length, 0);

  return (
    <div className="space-y-6">
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-4 space-y-2">
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm font-medium text-zinc-200">Artifact index</p>
          <span className="text-[10px] text-zinc-600 uppercase tracking-widest">
            {totalCount} {totalCount === 1 ? "artifact" : "artifacts"}
          </span>
        </div>
        <p className="text-xs text-zinc-500 leading-relaxed">
          {toolkitInstalled ? (
            <>
              No <code className="font-mono text-zinc-400">.claude/html-wiki/index.html</code>{" "}
              found yet — showing a structured view of artifacts under{" "}
              <code className="font-mono text-zinc-400">.claude/</code>. Generate the toolkit&apos;s
              HTML wiki to replace this with the cross-referenced view.
            </>
          ) : (
            <>
              The <span className="text-zinc-300 font-medium">arthai toolkit</span> isn&apos;t
              installed for this project, so no artifact directories exist yet. Once installed,
              this page lists plans, specs, knowledge base entries, and topic wikis grouped by
              type.
            </>
          )}
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {groups.map((group) => (
          <ArtifactGroupCard key={group.key} group={group} />
        ))}
      </div>
    </div>
  );
}

function ArtifactGroupCard({ group }: { group: WikiArtifactGroup }) {
  const isEmpty = group.artifacts.length === 0;

  return (
    <section className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden flex flex-col">
      <header className="px-4 py-3 border-b border-zinc-800 flex items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-zinc-200">{group.label}</h2>
          <p className="text-[10px] text-zinc-600 mt-0.5">{group.hint}</p>
        </div>
        <span className="text-[10px] text-zinc-500 font-mono flex-shrink-0">
          {group.artifacts.length}
        </span>
      </header>

      <p className="px-4 py-2 text-[10px] font-mono text-zinc-600 border-b border-zinc-800/60">
        {group.source}/
      </p>

      {isEmpty ? (
        <div className="px-4 py-6 text-xs text-zinc-600 text-center">
          No files yet
        </div>
      ) : (
        <ul className="divide-y divide-zinc-800/60">
          {group.artifacts.slice(0, 8).map((artifact) => (
            <li
              key={artifact.relPath}
              className="px-4 py-2 flex items-center justify-between gap-3 hover:bg-zinc-800/30 transition-colors"
            >
              <div className="min-w-0 flex-1">
                <p className="text-xs text-zinc-300 font-mono truncate" title={artifact.relPath}>
                  {artifact.name}
                </p>
              </div>
              <div className="flex-shrink-0 flex items-center gap-3 text-[10px] text-zinc-600 font-mono">
                <span>{formatSize(artifact.sizeBytes)}</span>
                <span>{formatRelative(artifact.modifiedAt)}</span>
              </div>
            </li>
          ))}
          {group.artifacts.length > 8 ? (
            <li className="px-4 py-2 text-[10px] text-zinc-600 italic">
              + {group.artifacts.length - 8} more
            </li>
          ) : null}
        </ul>
      )}
    </section>
  );
}
