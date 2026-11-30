/**
 * queries-memory — server-side reads for the arth-memory integration
 * (why-panels + integrations card). Everything here is fail-open: memory
 * off/unreachable ⇒ nulls, and the panels render nothing.
 */

import "server-only";
import { eq } from "drizzle-orm";
import {
  appSettings,
  getMemoryAbCut,
  MEMORY_STATUS_KEY,
  memoryCitationsFor,
  memoryConfigured,
  memoryUrl,
  probeMemory,
  type MemoryCitation,
  type MemoryStatusSnapshot,
} from "@arth/engine";
import { getDb } from "@/lib/db";

export interface MemoryWhyData {
  scopeKey: string;
  citations: MemoryCitation[];
}

/** Top-N compiled-context citations for a knowledge page's why-panel. */
export async function getMemoryWhy(
  task: string,
  scopeKey: string,
  topN = 8,
): Promise<MemoryWhyData | null> {
  if (!memoryConfigured()) return null;
  try {
    const citations = await memoryCitationsFor(task, scopeKey, topN);
    if (citations.length === 0) return null;
    return { scopeKey, citations };
  } catch {
    return null;
  }
}

export interface MemoryIntegrationStatus {
  configured: boolean;
  connected: boolean;
  url: string | null;
  /** Cumulative items the sink has published (the “N items” count). */
  totalItems: number;
  sinkOk: boolean;
  lastPublishAt: string | null;
}

export async function getMemoryIntegrationStatus(): Promise<MemoryIntegrationStatus> {
  if (!memoryConfigured()) {
    return {
      configured: false, connected: false, url: null,
      totalItems: 0, sinkOk: false, lastPublishAt: null,
    };
  }
  const connected = await probeMemory();
  let snapshot: Partial<MemoryStatusSnapshot> = {};
  try {
    const rows = await getDb()
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, MEMORY_STATUS_KEY));
    snapshot = (rows[0]?.value as Partial<MemoryStatusSnapshot>) ?? {};
  } catch {
    // status row is advisory
  }
  return {
    configured: true,
    connected,
    url: memoryUrl(),
    totalItems: snapshot.totalItems ?? 0,
    sinkOk: snapshot.sinkOk ?? false,
    lastPublishAt: snapshot.lastPublishAt ?? null,
  };
}

/** Phase 3 A/B cut — memory-fed vs memory-absent finished runs. */
export async function getMemoryAbCutForCard() {
  if (!memoryConfigured()) return null;
  try {
    const cut = await getMemoryAbCut(getDb());
    if (cut.memoryFed.runs === 0 && cut.memoryAbsent.runs === 0) return null;
    return cut;
  } catch {
    return null;
  }
}
