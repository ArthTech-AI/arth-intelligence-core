import { eq, and, desc, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { EngineDb } from "./db.js";
import {
  projects,
  sessions,
  agents,
  events,
  patterns,
  sessionFacets,
  hookScores,
} from "./schema.js";
import type {
  ProjectId,
  SessionId,
  AgentId,
  ToolName,
  SessionStatus,
  AgentStatus,
  PatternType,
} from "@arth/shared";

// ─── Projects ─────────────────────────────────────────────────────────────────

export interface CreateProjectInput {
  id?: string;
  name: string;
  path: string;
  gitRemote?: string;
  config: Record<string, unknown>;
}

export async function createProject(
  db: EngineDb,
  input: CreateProjectInput
): Promise<string> {
  const id = input.id ?? nanoid();
  const now = new Date().toISOString();
  await db.insert(projects).values({
    id,
    name: input.name,
    path: input.path,
    gitRemote: input.gitRemote ?? null,
    config: JSON.stringify(input.config),
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function getProject(db: EngineDb, id: ProjectId) {
  const [row] = await db.select().from(projects).where(eq(projects.id, id));
  return row ?? null;
}

export async function listProjects(db: EngineDb) {
  return db.select().from(projects);
}

export async function updateProject(
  db: EngineDb,
  id: ProjectId,
  data: Partial<{ name: string; path: string; gitRemote: string; config: Record<string, unknown> }>
) {
  const updates: Record<string, unknown> = {
    updatedAt: new Date().toISOString(),
  };
  if (data.name !== undefined) updates.name = data.name;
  if (data.path !== undefined) updates.path = data.path;
  if (data.gitRemote !== undefined) updates.gitRemote = data.gitRemote;
  if (data.config !== undefined) updates.config = JSON.stringify(data.config);

  await db.update(projects).set(updates).where(eq(projects.id, id));
}

export async function deleteProject(db: EngineDb, id: ProjectId) {
  await db.delete(projects).where(eq(projects.id, id));
}

// ─── Sessions ─────────────────────────────────────────────────────────────────

export interface CreateSessionInput {
  projectId: ProjectId;
  tool: ToolName;
  status?: SessionStatus;
  pid?: number;
  startedAt?: string;
  endedAt?: string;
  totalCost?: number | null;
  /**
   * #97: optional canonical session id. When provided, sessions_v1.id is
   * set to this value instead of a generated nanoid. Callers pass the
   * JSONL session UUID so sessions_v1.id == JSONL session_id == the
   * id used by spans, traces, and session_segments — enabling the
   * orchestrate→OTel bridge's synthesized rows to join cleanly with the
   * sessions_v1 stub.
   */
  id?: string;
}

export async function createSession(
  db: EngineDb,
  input: CreateSessionInput
): Promise<string> {
  const id = input.id ?? nanoid();
  const now = new Date().toISOString();
  await db.insert(sessions).values({
    id,
    projectId: input.projectId,
    tool: input.tool,
    status: input.status ?? "active",
    pid: input.pid ?? null,
    startedAt: input.startedAt ?? now,
    endedAt: input.endedAt ?? null,
    totalCost: input.totalCost === undefined ? 0 : input.totalCost,
  })
  // Idempotent — if the row already exists (e.g., bridge wrote a stub before
  // ingestion ran), do nothing. Caller still receives the canonical id.
  .onConflictDoNothing({ target: sessions.id });
  return id;
}

export async function updateSession(
  db: EngineDb,
  id: SessionId,
  data: Partial<{
    status: SessionStatus;
    endedAt: string;
    totalCost: number;
  }>
) {
  await db.update(sessions).set(data).where(eq(sessions.id, id));
}

/**
 * #80: Stamp sessions_v1.run_id after ingestion links a JSONL session to a run.
 * Called by ingestion-worker when run_phases.session_id matches the JSONL UUID.
 * No-op if the session row already has a run_id (idempotent).
 */
export async function stampSessionRunId(
  db: EngineDb,
  sessionId: SessionId,
  runId: string
): Promise<boolean> {
  // Returns true iff a row was actually stamped. The caller (RemoteBridgeRegistry)
  // uses this to dedupe only on success — otherwise an early call (before the
  // sessions_v1 row exists, e.g. the first cloud OTLP batch) would no-op yet be
  // marked "linked", and the run↔session link would never get written.
  const updated = await db
    .update(sessions)
    .set({ runId })
    .where(and(eq(sessions.id, sessionId), sql`run_id IS NULL`))
    .returning({ id: sessions.id });
  return updated.length > 0;
}

export async function getSession(db: EngineDb, id: SessionId) {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
  return row ?? null;
}

export async function getActiveSessions(db: EngineDb, projectId: ProjectId) {
  return db
    .select()
    .from(sessions)
    .where(
      and(eq(sessions.projectId, projectId), eq(sessions.status, "active"))
    );
}

export async function listSessions(db: EngineDb, projectId: ProjectId) {
  return db
    .select()
    .from(sessions)
    .where(eq(sessions.projectId, projectId))
    .orderBy(desc(sessions.startedAt));
}

// ─── Agents ───────────────────────────────────────────────────────────────────

export interface CreateAgentInput {
  sessionId: SessionId;
  name: string;
  model: string;
  role: string;
  status?: AgentStatus;
}

export async function createAgent(db: EngineDb, input: CreateAgentInput): Promise<string> {
  const id = nanoid();
  const now = new Date().toISOString();
  await db.insert(agents).values({
    id,
    sessionId: input.sessionId,
    name: input.name,
    model: input.model,
    role: input.role,
    status: input.status ?? "spawning",
    cost: 0,
    startedAt: now,
  });
  return id;
}

export async function updateAgent(
  db: EngineDb,
  id: AgentId,
  data: Partial<{
    status: AgentStatus;
    cost: number;
    endedAt: string;
  }>
) {
  await db.update(agents).set(data).where(eq(agents.id, id));
}

export async function getActiveAgents(db: EngineDb, sessionId: SessionId) {
  return db
    .select()
    .from(agents)
    .where(
      and(eq(agents.sessionId, sessionId), eq(agents.status, "running"))
    );
}

// ─── Events ───────────────────────────────────────────────────────────────────

export interface RecordEventInput {
  sessionId: SessionId;
  agentId?: AgentId;
  type: string;
  data: Record<string, unknown>;
}

export async function recordEvent(db: EngineDb, input: RecordEventInput): Promise<string> {
  const id = nanoid();
  const now = new Date().toISOString();
  await db.insert(events).values({
    id,
    sessionId: input.sessionId,
    agentId: input.agentId ?? null,
    type: input.type,
    data: JSON.stringify(input.data),
    timestamp: now,
  });
  return id;
}

export async function getEvents(
  db: EngineDb,
  sessionId: SessionId,
  limit = 100
) {
  return db
    .select()
    .from(events)
    .where(eq(events.sessionId, sessionId))
    .orderBy(desc(events.timestamp))
    .limit(limit);
}

// ─── Patterns ─────────────────────────────────────────────────────────────────

export interface RecordPatternInput {
  projectId?: string;
  type: PatternType;
  trigger: string;
  outcome: string;
  confidence?: number;
}

export async function recordPattern(
  db: EngineDb,
  input: RecordPatternInput
): Promise<string> {
  const id = nanoid();
  const now = new Date().toISOString();
  await db.insert(patterns).values({
    id,
    projectId: input.projectId ?? null,
    type: input.type,
    trigger: input.trigger,
    outcome: input.outcome,
    confidence: input.confidence ?? 0.5,
    count: 1,
    lastSeen: now,
    createdAt: now,
  });
  return id;
}

export async function queryPatterns(
  db: EngineDb,
  type: PatternType,
  trigger: string
) {
  return db
    .select()
    .from(patterns)
    .where(and(eq(patterns.type, type), eq(patterns.trigger, trigger)))
    .orderBy(desc(patterns.confidence));
}

export async function updatePattern(
  db: EngineDb,
  id: string,
  data: Partial<{
    outcome: string;
    confidence: number;
    count: number;
    lastSeen: string;
  }>
) {
  await db.update(patterns).set(data).where(eq(patterns.id, id));
}

export async function getAllPatterns(db: EngineDb, projectId?: string) {
  if (projectId) {
    return db
      .select()
      .from(patterns)
      .where(eq(patterns.projectId, projectId));
  }
  return db.select().from(patterns);
}

// ─── Session Facets ─────────────────────────────────────────────────────────

export interface IngestSessionFacetsInput {
  sessionId: string;
  projectId?: string;
  outcome: string;
  sessionType: string;
  claudeHelpfulness: string;
  briefSummary?: string;
  underlyingGoal?: string;
  primarySuccess?: string;
  goalCategories: Record<string, number>;
  frictionCounts: Record<string, number>;
  satisfactionCounts?: Record<string, number>;
}

export async function ingestSessionFacets(
  db: EngineDb,
  input: IngestSessionFacetsInput,
): Promise<string> {
  // Skip if already ingested
  const existing = await db
    .select({ id: sessionFacets.id })
    .from(sessionFacets)
    .where(eq(sessionFacets.sessionId, input.sessionId))
    .limit(1);
  if (existing.length > 0) return existing[0].id;

  const id = nanoid();
  await db.insert(sessionFacets).values({
    id,
    sessionId: input.sessionId,
    projectId: input.projectId ?? null,
    outcome: input.outcome,
    sessionType: input.sessionType,
    claudeHelpfulness: input.claudeHelpfulness,
    briefSummary: input.briefSummary ?? null,
    underlyingGoal: input.underlyingGoal ?? null,
    primarySuccess: input.primarySuccess ?? null,
    goalCategories: JSON.stringify(input.goalCategories),
    frictionCounts: JSON.stringify(input.frictionCounts),
    satisfactionCounts: input.satisfactionCounts
      ? JSON.stringify(input.satisfactionCounts)
      : null,
    ingestedAt: new Date().toISOString(),
  });
  return id;
}

export async function getSessionFacets(db: EngineDb, sessionId: string) {
  const [row] = await db
    .select()
    .from(sessionFacets)
    .where(eq(sessionFacets.sessionId, sessionId));
  return row ?? null;
}

export async function listProjectFacets(db: EngineDb, projectId: string) {
  return db
    .select()
    .from(sessionFacets)
    .where(eq(sessionFacets.projectId, projectId))
    .orderBy(desc(sessionFacets.ingestedAt));
}

// ─── Hook Scores ────────────────────────────────────────────────────────────

export interface RecordHookOutcomeInput {
  hookName: string;
  projectId?: string;
  sessionPresent: boolean;
  sessionSuccess: boolean;
}

export async function recordHookOutcome(
  db: EngineDb,
  input: RecordHookOutcomeInput,
): Promise<void> {
  const key = `${input.hookName}:${input.projectId ?? "global"}`;
  const [existing] = await db
    .select()
    .from(hookScores)
    .where(
      and(
        eq(hookScores.hookName, input.hookName),
        input.projectId
          ? eq(hookScores.projectId, input.projectId)
          : eq(hookScores.projectId, ""),
      ),
    );

  const now = new Date().toISOString();

  if (!existing) {
    await db.insert(hookScores).values({
      id: nanoid(),
      hookName: input.hookName,
      projectId: input.projectId ?? null,
      sessionsPresent: input.sessionPresent ? 1 : 0,
      sessionsAbsent: input.sessionPresent ? 0 : 1,
      successWithHook: input.sessionPresent && input.sessionSuccess ? 1 : 0,
      successWithoutHook: !input.sessionPresent && input.sessionSuccess ? 1 : 0,
      effectivenessScore: 0,
      totalRuns: 1,
      lastUsed: now,
      updatedAt: now,
    });
    return;
  }

  const newPresent = existing.sessionsPresent + (input.sessionPresent ? 1 : 0);
  const newAbsent = existing.sessionsAbsent + (input.sessionPresent ? 0 : 1);
  const newSuccessWith =
    existing.successWithHook + (input.sessionPresent && input.sessionSuccess ? 1 : 0);
  const newSuccessWithout =
    existing.successWithoutHook + (!input.sessionPresent && input.sessionSuccess ? 1 : 0);

  const rateWith = newPresent > 0 ? newSuccessWith / newPresent : 0;
  const rateWithout = newAbsent > 0 ? newSuccessWithout / newAbsent : 0;
  const effectiveness = rateWith - rateWithout;

  await db
    .update(hookScores)
    .set({
      sessionsPresent: newPresent,
      sessionsAbsent: newAbsent,
      successWithHook: newSuccessWith,
      successWithoutHook: newSuccessWithout,
      effectivenessScore: effectiveness,
      totalRuns: existing.totalRuns + 1,
      lastUsed: now,
      updatedAt: now,
    })
    .where(eq(hookScores.id, existing.id));
}

export async function getHookScores(db: EngineDb, projectId?: string) {
  if (projectId) {
    return db
      .select()
      .from(hookScores)
      .where(eq(hookScores.projectId, projectId))
      .orderBy(desc(hookScores.effectivenessScore));
  }
  return db.select().from(hookScores).orderBy(desc(hookScores.effectivenessScore));
}
