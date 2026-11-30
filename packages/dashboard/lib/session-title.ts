import "server-only";

import { eq, asc, sql } from "drizzle-orm";
import { sessionSegments, spans, traces } from "./traces-schema";
import { getDb } from "./db";

const PROMPT_KEYS = [
  "user.prompt_full",
  "user.prompt_teaser",
  "user.answer_full",
  "user.answer",
  "gen_ai.prompt.0.content",
  "prompt",
  "user_message.content",
  "message.content",
];

function extractPromptFromAttributes(attrs: Record<string, unknown>): string | null {
  for (const key of PROMPT_KEYS) {
    const val = attrs[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.lastIndexOf(" ", maxLen);
  return cut > 0 ? text.slice(0, cut) + "…" : text.slice(0, maxLen) + "…";
}

export async function extractSessionTitle(sessionId: string): Promise<string | null> {
  const db = getDb();

  const segments = await db
    .select({ traceIdsCsv: sessionSegments.traceIdsCsv })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId))
    .orderBy(asc(sessionSegments.segmentIdx));

  let traceIds: string[] = [];

  for (const seg of segments) {
    if (seg.traceIdsCsv) {
      traceIds = seg.traceIdsCsv
        .split(",")
        .map((id: string) => id.trim())
        .filter(Boolean);
      if (traceIds.length > 0) break;
    }
  }

  if (traceIds.length === 0) {
    const traceRows = await db
      .select({ traceId: traces.traceId })
      .from(traces)
      .where(eq(traces.sessionId, sessionId));
    traceIds = traceRows.map((t: { traceId: string }) => t.traceId);
  }

  if (traceIds.length === 0) return null;

  const spanList = await db
    .select({ name: spans.name, attributes: spans.attributes })
    .from(spans)
    .where(sql`${spans.traceId} IN (${sql.join(traceIds.map((id: string) => sql`${id}`), sql`, `)})`)
    .orderBy(asc(spans.seq))
    .limit(50);

  for (const span of spanList) {
    if (!span.attributes) continue;
    const attrs = span.attributes as Record<string, unknown>;
    const prompt = extractPromptFromAttributes(attrs);
    if (prompt) return truncate(prompt, 80);
  }

  return null;
}
