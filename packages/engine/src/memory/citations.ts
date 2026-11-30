/**
 * Memory citations (Phase 3) — `get_recommendation` attaches the top-N
 * items arth-memory's context compiler returns for the project, so a
 * recommendation can say WHY with links back to remembered evidence.
 *
 * The context payload shape is arth-memory's; we read it defensively:
 * any array of objects under items/facts/decisions/constraints counts,
 * each entry contributing statement + source_id + provenance when present.
 */

import { getMemoryContext } from "./client.js";
import { isMemoryAttached } from "./config.js";

export interface MemoryCitation {
  statement: string;
  source_id?: string;
  kind?: string;
  provenance?: unknown;
}

const ARRAY_KEYS = ["items", "facts", "decisions", "constraints", "context"] as const;

function toCitation(entry: unknown, kindHint?: string): MemoryCitation | null {
  if (typeof entry === "string") return { statement: entry, kind: kindHint };
  if (!entry || typeof entry !== "object") return null;
  const o = entry as Record<string, unknown>;
  const statement = o.statement ?? o.text ?? o.content ?? o.summary;
  if (typeof statement !== "string" || !statement.trim()) return null;
  return {
    statement: statement.trim(),
    source_id: typeof o.source_id === "string" ? o.source_id : undefined,
    kind: typeof o.kind === "string" ? o.kind : kindHint,
    provenance: o.provenance,
  };
}

export async function memoryCitationsFor(
  task: string,
  scopeKey: string,
  topN = 5,
): Promise<MemoryCitation[]> {
  if (!isMemoryAttached()) return [];
  const ctx = await getMemoryContext(task, scopeKey);
  if (!ctx) return [];
  const citations: MemoryCitation[] = [];
  for (const key of ARRAY_KEYS) {
    const arr = ctx[key];
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      const c = toCitation(entry, key === "items" ? undefined : key.replace(/s$/, ""));
      if (c) citations.push(c);
      if (citations.length >= topN) return citations;
    }
  }
  return citations;
}
