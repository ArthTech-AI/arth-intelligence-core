/**
 * findings-repo — CRUD for the cloud_findings table (one row per cloud run).
 * Upsert-by-run so a re-upload replaces the prior parse.
 */

import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { cloudFindings } from "../state/schema.js";
import type { CloudFindingsRow } from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import type { FindingsDoc } from "@arth/shared";

export interface UpsertFindingsInput {
  runId: string;
  kind: string;
  artifacts: Record<string, string>;
  parsed: FindingsDoc;
}

export function createFindingsRepo(db: EngineDb) {
  return {
    async upsert(input: UpsertFindingsInput): Promise<CloudFindingsRow> {
      const now = new Date();
      const [row] = await db
        .insert(cloudFindings)
        .values({
          id: `cf_${nanoid()}`,
          runId: input.runId,
          kind: input.kind,
          artifacts: input.artifacts,
          parsed: input.parsed as unknown as Record<string, unknown>,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: cloudFindings.runId,
          set: {
            kind: input.kind,
            artifacts: input.artifacts,
            parsed: input.parsed as unknown as Record<string, unknown>,
            createdAt: now,
          },
        })
        .returning();
      if (!row) throw new Error("cloud_findings upsert returned no rows");
      return row;
    },

    async getByRun(runId: string): Promise<CloudFindingsRow | null> {
      const [row] = await db
        .select()
        .from(cloudFindings)
        .where(eq(cloudFindings.runId, runId))
        .limit(1);
      return row ?? null;
    },
  };
}

export type FindingsRepo = ReturnType<typeof createFindingsRepo>;
