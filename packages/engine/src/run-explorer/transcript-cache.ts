/**
 * transcript-cache.ts — in-process cache of per-file extraction results, keyed by
 * (path, mtime, size). A live session refreshes every 2-4 s; only files whose
 * mtime or size changed are re-read and re-parsed (plan Risk 10 / red-team
 * ATTACK-7). Bounded LRU so a long-running server cannot grow without limit.
 */
import { promises as fs } from "node:fs";
import { extractTurns, type ExtractResult } from "./extract-turns.js";
import { TranscriptReadError, type TranscriptDescriptor } from "./transcript-files.js";

const MAX_ENTRIES = 32;
const entries = new Map<string, ExtractResult>();
const stats = { hits: 0, misses: 0 };

const keyOf = (d: Pick<TranscriptDescriptor, "path" | "mtimeMs" | "size">): string => `${d.path}\u0000${d.mtimeMs}\u0000${d.size}`;

export function transcriptCacheStats(): { hits: number; misses: number; size: number } {
  return { hits: stats.hits, misses: stats.misses, size: entries.size };
}

export function clearTranscriptCache(): void {
  entries.clear();
  stats.hits = 0;
  stats.misses = 0;
}

/** Extraction result for one transcript; parses only on a cache miss. */
export async function loadExtract(d: TranscriptDescriptor): Promise<ExtractResult> {
  const k = keyOf(d);
  const hit = entries.get(k);
  if (hit !== undefined) {
    entries.delete(k); // refresh LRU position
    entries.set(k, hit);
    stats.hits++;
    return hit;
  }
  let text: string;
  try {
    text = await fs.readFile(d.path, "utf8");
  } catch (e) {
    throw new TranscriptReadError(d.path, e);
  }
  const r = extractTurns(text);
  stats.misses++;
  entries.set(k, r);
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
  return r;
}
