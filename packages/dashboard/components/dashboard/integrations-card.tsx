/**
 * IntegrationsCard — the single integrations status card
 * (integration plan Phase 1): `memory: connected · N items · sink ✓`.
 *
 * Hidden entirely when no integration is configured — the default install
 * shows nothing new.
 */

import { getMemoryAbCutForCard, getMemoryIntegrationStatus } from "@/lib/queries-memory";
import { routerUrl } from "@/lib/queries-routing";

function pct(v: number | null): string {
  return v == null ? "—" : `${Math.round(v * 100)}%`;
}

export async function IntegrationsCard() {
  const [memory, abCut] = await Promise.all([
    getMemoryIntegrationStatus(),
    getMemoryAbCutForCard(),
  ]);
  const router = routerUrl();
  if (!memory.configured && !router) return null;

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
      <h2 className="text-sm font-semibold text-zinc-200 mb-2">Integrations</h2>
      <ul className="space-y-1 text-xs text-zinc-400">
        {memory.configured ? (
          <li className="flex items-center gap-2">
            <span
              className={`inline-block w-1.5 h-1.5 rounded-full ${memory.connected ? "bg-emerald-500" : "bg-zinc-600"}`}
            />
            <span className="font-mono text-zinc-300">memory:</span>
            <span>{memory.connected ? "connected" : "unreachable"}</span>
            <span className="text-zinc-600">·</span>
            <span>{memory.totalItems} items</span>
            <span className="text-zinc-600">·</span>
            <span>
              sink {memory.sinkOk ? "✓" : memory.lastPublishAt ? "⚠" : "—"}
            </span>
          </li>
        ) : null}
        {router ? (
          <li className="flex items-center gap-2">
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500" />
            <span className="font-mono text-zinc-300">router:</span>
            <span className="truncate">{router}</span>
          </li>
        ) : null}
        {abCut ? (
          <li className="text-[11px] text-zinc-500">
            A/B: memory-fed {pct(abCut.memoryFed.successRate)} success over{" "}
            {abCut.memoryFed.runs} runs · memory-absent{" "}
            {pct(abCut.memoryAbsent.successRate)} over {abCut.memoryAbsent.runs}
          </li>
        ) : null}
      </ul>
    </section>
  );
}
