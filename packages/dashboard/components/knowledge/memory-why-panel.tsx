/**
 * MemoryWhyPanel — "why" panel on knowledge pages (integration plan Phase 1).
 *
 * Reads GET /memory/context?task=…&scope_key=<owner/repo> from arth-memory
 * and renders the top citations alongside the cloud_findings content.
 * Renders nothing when memory is off, unreachable, or empty (fail-open, F8).
 */

import { getMemoryWhy } from "@/lib/queries-memory";

export async function MemoryWhyPanel({
  scopeKey,
  task,
}: {
  /** Canonical project id — the arth-memory scope key (owner/repo slug). */
  scopeKey: string;
  /** Task string handed to the context compiler. */
  task: string;
}) {
  const why = await getMemoryWhy(task, scopeKey);
  if (!why) return null;

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-sm font-semibold text-zinc-200">
          Why — org memory
        </h2>
        <span className="text-[11px] text-zinc-500 font-mono">{why.scopeKey}</span>
      </div>
      <ul className="space-y-2">
        {why.citations.map((c, i) => (
          <li key={c.source_id ?? i} className="text-xs text-zinc-400 leading-relaxed">
            <span className="text-zinc-300">{c.statement}</span>
            <span className="ml-2 text-[10px] uppercase tracking-wide text-zinc-600">
              {c.kind ?? "memory"}
            </span>
            {c.source_id ? (
              <span className="ml-2 text-[10px] font-mono text-zinc-600">
                {c.source_id}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
