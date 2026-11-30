import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getSessionAgentDag } from "@/lib/queries-agent-dag";
import { getSessionSkillCost } from "@/lib/queries-cost-rollup";
import { explainSession, explainAvailable } from "@/lib/explain-session";
import { getDb } from "@/lib/db";
import { traces } from "@/lib/traces-schema";

// On-demand grounded session explanation (Approach B). Opt-in via the "Explain"
// button — never auto-runs. Cached per session, but ONLY for completed sessions
// (an active session's facts keep changing, so a cached narrative would go stale),
// and the cache is size-bounded so a long-running dashboard can't grow unbounded.
const MAX_CACHE = 200;
const cache = new Map<string, string>();

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await params;

  // Graceful degradation: no API key configured → feature unavailable (200, not
  // 500), so keyless installs don't error. The setup flow doesn't provision a key.
  if (!explainAvailable()) {
    return NextResponse.json({ explanation: null, unavailable: true });
  }

  const cached = cache.get(sessionId);
  if (cached) return NextResponse.json({ explanation: cached, cached: true });

  try {
    const [dag, skillCost] = await Promise.all([
      getSessionAgentDag(sessionId),
      getSessionSkillCost(sessionId),
    ]);
    if (!dag || dag.nodes.length === 0) {
      return NextResponse.json({ explanation: null });
    }

    // Real project context for the narrative (SessionAgentDag doesn't carry it).
    const [trace] = await getDb()
      .select({ projectId: traces.projectId })
      .from(traces)
      .where(eq(traces.sessionId, sessionId))
      .limit(1);
    const projectId = trace?.projectId ?? null;

    const explanation = await explainSession({ dag, skillCost, projectId });

    // Cache only completed sessions; bound the size (evict oldest).
    if (dag.status !== "active") {
      if (cache.size >= MAX_CACHE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(sessionId, explanation);
    }
    return NextResponse.json({ explanation });
  } catch (err) {
    console.error("[explain] failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Could not generate explanation." }, { status: 500 });
  }
}
