/**
 * Integration test for the Run Explorer DB-backed loaders (phase spans and
 * recorded quality). Needs an explicit DATABASE_URL (see test-db-url.ts);
 * skipped when unset. Uses unique ids and deletes only its own rows.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import { getTestDbUrl, hasTestDb } from "../test-db-url.js";
import { loadPhaseSpans, loadRecordedQuality } from "../../run-explorer/read-model.js";

const U = `rxl-${Date.now()}`;
const PROJECT = `${U}-proj`;
const SESSION = `${U}-sess`;
const SESSION_NO_RUN = `${U}-sess-norun`;
const RUN = `${U}-run`;
const TRACE = `${U}-trace`;

let client: postgres.Sql;
let db: EngineDb;

describe.skipIf(!hasTestDb())("run-explorer loaders (integration)", () => {
  beforeAll(async () => {
    client = postgres(getTestDbUrl());
    db = drizzle(client, { schema });
    const now = new Date();
    await db.insert(schema.projects).values({
      id: PROJECT, name: U, path: `/work/${U}`, config: "{}", createdAt: now.toISOString(), updatedAt: now.toISOString(),
    });
    await db.insert(schema.runs).values({
      id: RUN, projectId: PROJECT, goal: "g", status: "completed", createdAt: now, updatedAt: now,
    });
    await db.insert(schema.runPhases).values([
      { id: `${U}-p0`, runId: RUN, phase: "implement", phaseIdx: 0, status: "completed" },
      { id: `${U}-p1`, runId: RUN, phase: "qa", phaseIdx: 1, status: "failed" },
    ]);
    await db.insert(schema.sessions).values([
      { id: SESSION, projectId: PROJECT, tool: "claude-code", status: "completed", startedAt: now.toISOString(), runId: RUN },
      { id: SESSION_NO_RUN, projectId: PROJECT, tool: "claude-code", status: "completed", startedAt: now.toISOString() },
    ]);
    await db.insert(schema.traces).values({ traceId: TRACE, sessionId: SESSION });
    await db.insert(schema.spans).values([
      { spanId: `${U}-s1`, traceId: TRACE, name: "a", skillName: "planning", startNs: 2_000_000_000n },
      { spanId: `${U}-s0`, traceId: TRACE, name: "b", skillName: "implement", startNs: 5_000_000_000n },
      { spanId: `${U}-sn`, traceId: TRACE, name: "c", skillName: null, startNs: 6_000_000_000n },
    ]);
  });

  afterAll(async () => {
    await client`DELETE FROM spans WHERE trace_id = ${TRACE}`;
    await client`DELETE FROM traces WHERE trace_id = ${TRACE}`;
    await client`DELETE FROM sessions_v1 WHERE project_id = ${PROJECT}`;
    await client`DELETE FROM run_phases WHERE run_id = ${RUN}`;
    await client`DELETE FROM runs WHERE id = ${RUN}`;
    await client`DELETE FROM projects WHERE id = ${PROJECT}`;
    await client.end();
  });

  it("loadPhaseSpans returns skill spans in start order, ns converted to ms, nulls excluded", async () => {
    expect(await loadPhaseSpans(db, SESSION)).toEqual([
      { skillName: "planning", startMs: 2000 },
      { skillName: "implement", startMs: 5000 },
    ]);
  });

  it("loadPhaseSpans is empty for a session with no spans", async () => {
    expect(await loadPhaseSpans(db, SESSION_NO_RUN)).toEqual([]);
  });

  it("loadRecordedQuality maps run status, qa and review_pr phases (missing -> null)", async () => {
    expect(await loadRecordedQuality(db, SESSION)).toEqual({
      outcome: "completed",
      tests: "failed",
      reviewVerdict: null,
    });
  });

  it("loadRecordedQuality is null without run linkage or for an unknown session", async () => {
    expect(await loadRecordedQuality(db, SESSION_NO_RUN)).toBeNull();
    expect(await loadRecordedQuality(db, `${U}-missing`)).toBeNull();
  });
});
