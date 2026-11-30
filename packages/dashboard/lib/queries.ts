import crypto from "node:crypto";
import { eq, and, sql, desc, gte, inArray } from "drizzle-orm";
import {
  projects,
  sessions,
  toolScores,
  patterns,
  events,
  agentScores,
  skillScores,
  hookScores,
  sessionFacets,
  generateInsights,
  persistInsights,
  loadInsights,
  computeVelocityScore,
} from "@arth/engine";
import type { Insight, VelocityResult } from "@arth/engine";
import type { SessionSnapshot } from "@arth/engine";
export type { SessionSnapshot, SessionPhase, SessionFacetsData, ToolkitAction, GitState, SubagentSnapshot } from "@arth/engine";
export { getProjectGitState } from "@arth/engine";
import { sessionSegments } from "./traces-schema";
import { getDb } from "./db";
import { sevenDaysAgo, todayMidnightIso } from "./date-helpers";
import type { ProjectData } from "@/components/hub/project-card";

// ─── Single Project Query ─────────────────────────────────────────────────────

export async function getProjectById(id: string) {
  const db = getDb();
  const [project] = await db.select().from(projects).where(eq(projects.id, id));
  return project ?? null;
}

/**
 * Lightweight list of projects for the run-starter picker on /runs.
 *
 * Source of truth = "any codebase OTel hooks have ever sent a session from",
 * not just rows that happen to be in the `projects` table. So we union:
 *   1. existing projects (registered explicitly)
 *   2. distinct project_id paths from session_segments (observed via OTel)
 * For observed paths missing a projects row, we lazy-register them so the
 * subsequent run-kickoff POST has a valid project id to target.
 *
 * Excludes test fixtures: /tmp/, /integ/, /test/, /bench/, /tree/.
 */
export interface ProjectPickerRow {
  id: string;
  name: string;
  path: string;
}

const TEST_PATH_PREFIXES = [
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/integ/",
  "/test/",
  "/bench/",
  "/tree/",
];

function isTestFixturePath(path: string): boolean {
  if (path === "/tmp") return true;
  // Worktrees are ephemeral git worktrees created by tooling — never user-facing projects.
  if (path.includes("/.claude/worktrees/")) return true;
  return TEST_PATH_PREFIXES.some((p) => path.startsWith(p));
}

function projectNameFromPath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  const name = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return name || path;
}

function deterministicProjectId(path: string): string {
  // Stable id derived from path — same path → same id across calls.
  // 12 hex chars of SHA-256 keeps it short while avoiding collisions for
  // realistic project counts (<10k).
  const hex = crypto.createHash("sha256").update(path).digest("hex").slice(0, 12);
  return `proj_obs_${hex}`;
}

export async function getProjectsForPicker(): Promise<ProjectPickerRow[]> {
  const db = getDb();

  // 1. Explicitly registered projects. We need to separate "user-registered"
  // (id NOT LIKE 'proj_obs_%') from "observed" (proj_obs_*) so the picker can
  // surface intentionally-registered ones first.
  const allRegistered = await db
    .select({ id: projects.id, name: projects.name, path: projects.path, updatedAt: projects.updatedAt })
    .from(projects)
    .orderBy(desc(projects.updatedAt));
  const visible = allRegistered.filter(
    (r) => !isTestFixturePath(r.path) && r.name !== "Test Project",
  );
  const explicit = visible.filter((r) => !r.id.startsWith("proj_obs_"));
  const previouslyObserved = visible.filter((r) => r.id.startsWith("proj_obs_"));
  const registeredPaths = new Set(visible.map((r) => r.path));

  // 2. Distinct paths observed via OTel session segments
  const observedRows = await db
    .selectDistinct({ path: sessionSegments.projectId })
    .from(sessionSegments);
  const observedPaths = observedRows
    .map((r) => r.path)
    .filter((p): p is string => !!p && !isTestFixturePath(p) && !registeredPaths.has(p));

  // 3. Lazy-register any observed paths that don't yet have a project row
  const nowIso = new Date().toISOString();
  const observed: ProjectPickerRow[] = [];
  for (const path of observedPaths) {
    const id = deterministicProjectId(path);
    const name = projectNameFromPath(path);
    try {
      await db
        .insert(projects)
        .values({
          id,
          name,
          path,
          gitRemote: null,
          config: "{}",
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .onConflictDoNothing({ target: projects.id });
      observed.push({ id, name, path });
    } catch {
      // Insert failures (e.g., transient connection error) are non-fatal —
      // the path simply won't appear in the picker this render.
    }
  }

  // Final order: explicitly-registered first, then observed (newly-inserted
  // this call + previously-observed), so the picker surfaces intentional
  // projects ahead of auto-discovered ones.
  return [
    ...explicit.map((r) => ({ id: r.id, name: r.name, path: r.path })),
    ...observed,
    ...previouslyObserved.map((r) => ({ id: r.id, name: r.name, path: r.path })),
  ];
}

// ─── Cloud Picker Query ────────────────────────────────────────────────────────

/**
 * Lightweight list of projects that are cloud-capable (have a gitRemote /
 * repoURL). Used by the unified New Run / CloudLauncher project-picker so
 * returning users can pick an existing project rather than re-entering the URL.
 *
 * Returns newest-updated first.  Local-only projects (no gitRemote) are excluded
 * since they cannot be cloned by the cloud sandbox.
 */
export interface CloudPickerProject {
  id: string;
  name: string;
  /** GitHub repo URL stored on the project (gitRemote column). */
  repoUrl: string;
  /** Local checkout path for write-back; may be empty/placeholder. */
  localPath: string;
}

export async function getCloudProjectsForPicker(): Promise<CloudPickerProject[]> {
  const db = getDb();
  const rows = await db
    .select({ id: projects.id, name: projects.name, path: projects.path, gitRemote: projects.gitRemote, updatedAt: projects.updatedAt })
    .from(projects)
    .orderBy(desc(projects.updatedAt));
  return rows
    .filter((r) => !!r.gitRemote && !isTestFixturePath(r.path) && r.name !== "Test Project")
    .map((r) => ({
      id: r.id,
      name: r.name,
      repoUrl: r.gitRemote!,
      localPath: r.path,
    }));
}

// ─── Hub Page Queries ──────────────────────────────────────────────────────────

/**
 * Get all projects with aggregate stats for the Hub page.
 * Returns ProjectData[] matching the project-card component interface exactly.
 */
export async function getHubProjects(): Promise<ProjectData[]> {
  const db = getDb();

  const allProjects = await db.select().from(projects);
  const todayIso = todayMidnightIso();

  const result: ProjectData[] = [];

  for (const project of allProjects) {
    const [projectSessions, velocityResult] = await Promise.all([
      db
        .select({ id: sessions.id, totalCost: sessions.totalCost, startedAt: sessions.startedAt, status: sessions.status })
        .from(sessions)
        .where(eq(sessions.projectId, project.id))
        .orderBy(desc(sessions.startedAt)),
      computeVelocityScore(db, project.id),
    ]);

    const sessionsToday = projectSessions.filter((s) => s.startedAt >= todayIso).length;
    const lastActive = projectSessions[0]?.startedAt ?? null;
    const cost = projectSessions.some((s) => s.totalCost === null) ? null
      : projectSessions.reduce((sum, s) => sum + (s.totalCost ?? 0), 0);
    const hasActive = projectSessions.some((s) => s.status === "active");
    const status: ProjectData["status"] = hasActive ? "active" : "idle";
    const velocity = velocityResult.score ?? 0;

    result.push({ id: project.id, name: project.name, status, sessionsToday, lastActive, cost, velocity });
  }

  return result;
}

/**
 * Get global stats for the Hub page.
 * Returns { projects, sessionsToday, costToday, costTotal, costDelta }.
 */
export async function getGlobalStats(): Promise<{
  projects: number;
  sessionsToday: number;
  costToday: number | null;
  costTotal: number | null;
  costDelta?: { value: number; direction: "up" | "down" };
}> {
  const db = getDb();

  const todayIso = todayMidnightIso();

  const now = new Date();
  const sevenDaysAgoStr = sevenDaysAgo().toISOString();
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();

  const [projectCount, todayRows, totalCostRow, recentCostRow, priorCostRow] = await Promise.all([
    db.select({ count: sql<number>`count(*)` }).from(projects),
    db
      .select({ count: sql<number>`count(*)`, cost: sql<number | null>`case when count(*) filter (where ${sessions.totalCost} is null) > 0 then null else coalesce(sum(${sessions.totalCost}), 0) end` })
      .from(sessions)
      .where(gte(sessions.startedAt, todayIso)),
    db
      .select({ total: sql<number | null>`case when count(*) filter (where ${sessions.totalCost} is null) > 0 then null else coalesce(sum(${sessions.totalCost}), 0) end` })
      .from(sessions),
    db
      .select({ total: sql<number | null>`case when count(*) filter (where ${sessions.totalCost} is null) > 0 then null else coalesce(sum(${sessions.totalCost}), 0) end` })
      .from(sessions)
      .where(gte(sessions.startedAt, sevenDaysAgoStr)),
    db
      .select({ total: sql<number | null>`case when count(*) filter (where ${sessions.totalCost} is null) > 0 then null else coalesce(sum(${sessions.totalCost}), 0) end` })
      .from(sessions)
      .where(and(gte(sessions.startedAt, fourteenDaysAgo), sql`${sessions.startedAt} < ${sevenDaysAgoStr}`)),
  ]);

  let costDelta: { value: number; direction: "up" | "down" } | undefined;
  const recent = Number(recentCostRow[0]?.total ?? 0);
  const prior = Number(priorCostRow[0]?.total ?? 0);
  if (prior > 0 && recentCostRow[0]?.total !== null && priorCostRow[0]?.total !== null) {
    const pctChange = Math.round(((recent - prior) / prior) * 100);
    if (pctChange !== 0) {
      costDelta = { value: Math.abs(pctChange), direction: pctChange > 0 ? "up" : "down" };
    }
  }

  return {
    projects: Number(projectCount[0]?.count ?? 0),
    sessionsToday: Number(todayRows[0]?.count ?? 0),
    costToday: todayRows[0]?.cost === null ? null : Number(todayRows[0]?.cost ?? 0),
    costTotal: totalCostRow[0]?.total === null ? null : Number(totalCostRow[0]?.total ?? 0),
    costDelta,
  };
}

// ─── Project Page Queries ──────────────────────────────────────────────────────

/**
 * Get patterns for a project.
 */
export async function getProjectPatterns(projectId: string) {
  const db = getDb();

  return db
    .select()
    .from(patterns)
    .where(eq(patterns.projectId, projectId));
}

/**
 * Get live session activity for a project.
 * Uses skipSessionIds so the scanner skips already-ingested files entirely.
 * Only parses files from the last 24h that haven't been ingested yet
 * (i.e., active or very recent sessions).
 */
export async function getSessionActivity(projectPath: string) {
  if (!projectPath) return [];

  const db = getDb();

  // Build the "already-ingested" set from BOTH sources:
  //   1. events.ingestion_record (set by the parser path)
  //   2. sessions_v1.id (set by the watcher path + RunRunner.onSessionId)
  //
  // Without (2), a freshly-restarted container has an empty ingestion_record
  // set until the parser catches up — so the host-side JSONL scan re-classifies
  // old finished sessions as "live" for a few minutes after every restart.
  // Pulling from sessions_v1 too means anything that's already a DB row never
  // shows up as live, eliminating the flicker.
  // Only TERMINAL sessions (completed | errored) get skipped from the live
  // scan via the sessions_v1 source. Active/idle sessions stay eligible so
  // toolkit sessions currently mid-run retain their full live-scan fidelity
  // (workflow, phases, subagents, latestActivity). This preserves the live
  // experience while eliminating the post-restart flicker where finished
  // sessions briefly re-appear as live until ingestion_record catches up.
  const [ingestedRows, sessionRows] = await Promise.all([
    db.select({ data: events.data }).from(events).where(eq(events.type, "ingestion_record")),
    db
      .select({ id: sessions.id })
      .from(sessions)
      .where(inArray(sessions.status, ["completed", "errored"])),
  ]);

  const skipIds = new Set<string>();
  for (const row of ingestedRows) {
    try {
      const parsed = JSON.parse(row.data) as { sessionId?: string };
      if (parsed.sessionId) skipIds.add(parsed.sessionId);
    } catch {
      // skip
    }
  }
  for (const row of sessionRows) {
    if (row.id) skipIds.add(row.id);
  }

  const { scanAllSessions: scan } = await import("@arth/engine");
  return scan(projectPath, { skipSessionIds: skipIds });
}

// ─── Sessions List Query ───────────────────────────────────────────────────────

export interface SessionListItem {
  sessionId: string;
  tool: string;
  taskType: string;
  outcome: string | null;
  briefSummary: string | null;
  costUsd: number | null;
  durationSecs: number;
  startedAt: string;
  /** Orchestrate run ID linked to this session (HIGH #8 deep-link badges). */
  runId?: string | null;
}

/**
 * Get all ingested sessions for a project, with facets data merged in.
 * Returns a flat list sorted by most recent first.
 */
export async function getProjectSessions(projectId: string): Promise<SessionListItem[]> {
  const db = getDb();

  // Join sessions with facets for outcome/summary data
  const rows = await db
    .select({
      sessionId: sessions.id,
      tool: sessions.tool,
      startedAt: sessions.startedAt,
      endedAt: sessions.endedAt,
      totalCost: sessions.totalCost,
      // HIGH #8: include runId for deep-link badge wiring
      runId: sessions.runId,
      // Facets columns (may be null)
      outcome: sessionFacets.outcome,
      briefSummary: sessionFacets.briefSummary,
      sessionType: sessionFacets.sessionType,
    })
    .from(sessions)
    .leftJoin(sessionFacets, eq(sessionFacets.sessionId, sessions.id))
    .where(eq(sessions.projectId, projectId))
    .orderBy(desc(sessions.startedAt));

  // We also need taskType — grab from events (ingestion_record has taskType embedded)
  // Build a map of sessionId -> taskType from events
  const eventRows = await db
    .select({ sessionId: events.sessionId, data: events.data })
    .from(events)
    .where(eq(events.type, "ingestion_record"));

  const taskTypeBySession = new Map<string, string>();
  for (const row of eventRows) {
    try {
      const parsed = JSON.parse(row.data) as {
        sessionId?: string;
        taskType?: string;
      };
      if (parsed.taskType) {
        taskTypeBySession.set(row.sessionId, parsed.taskType);
      }
    } catch {
      // skip
    }
  }

  // Pull task type from tool_scores via session start time proximity (best-effort)
  // Simpler fallback: read from tool_scores grouped by session
  const toolScoreRows = await db
    .select({ taskType: toolScores.taskType, tool: toolScores.tool })
    .from(toolScores)
    .where(eq(toolScores.projectId, projectId));

  const toolTaskMap = new Map<string, string>();
  for (const ts of toolScoreRows) {
    toolTaskMap.set(ts.tool, ts.taskType);
  }

  return rows.map((row) => {
    const taskType =
      taskTypeBySession.get(row.sessionId) ??
      toolTaskMap.get(row.tool) ??
      "unknown";

    // Compute duration from startedAt/endedAt timestamps
    let durationSecs = 0;
    if (row.endedAt && row.startedAt) {
      durationSecs = Math.round(
        (new Date(row.endedAt).getTime() - new Date(row.startedAt).getTime()) / 1000,
      );
      if (durationSecs < 0) durationSecs = 0;
    }

    return {
      sessionId: row.sessionId,
      tool: row.tool,
      taskType,
      outcome: row.outcome ?? null,
      briefSummary: row.briefSummary ?? null,
      costUsd: row.totalCost,
      durationSecs,
      startedAt: row.startedAt,
      runId: row.runId ?? null,
    };
  });
}

// ─── Merged Sessions Query ────────────────────────────────────────────────────

/**
 * Merge live-scanned sessions with ingested DB sessions for a project.
 * Deduplicates by sessionId, preferring live-scanned data when both exist.
 */
export async function getMergedProjectSessions(
  projectPath: string,
  projectId: string,
): Promise<SessionSnapshot[]> {
  const [liveSnapshots, dbSessions] = await Promise.all([
    getSessionActivity(projectPath),
    projectId ? getProjectSessions(projectId) : Promise.resolve([]),
  ]);

  // Build a set of sessionIds already covered by live scan
  const liveIds = new Set(liveSnapshots.map((s) => s.sessionId));

  // Convert DB-only sessions to SessionSnapshot shape
  const dbOnlySnapshots: SessionSnapshot[] = dbSessions
    .filter((item) => !liveIds.has(item.sessionId))
    .map((item) => ({
      sessionId: item.sessionId,
      tool: item.tool,
      taskType: item.taskType,
      status: "completed" as const,
      summary: item.briefSummary ?? "",
      startTime: item.startedAt,
      elapsedSecs: item.durationSecs,
      costUsd: item.costUsd,
      toolCalls: 0,
      filesModified: 0,
      model: item.tool,
      latestActivity: "",
      result: item.briefSummary ?? "",
      workflow: [],
      phases: [],
      subagents: [],
      branch: "",
      workflowId: item.sessionId,
      workflowName: "",
      merged: false,
      // HIGH #8: thread runId for deep-link badge wiring
      runId: item.runId ?? undefined,
      facets: item.outcome
        ? {
            session_id: item.sessionId,
            outcome: item.outcome as "fully_achieved" | "mostly_achieved" | "partially_achieved" | "not_achieved",
            session_type: "single_task" as const,
            claude_helpfulness: "",
            brief_summary: item.briefSummary ?? undefined,
            goal_categories: {},
            friction_counts: {},
          }
        : undefined,
    }));

  return [...liveSnapshots, ...dbOnlySnapshots];
}

// ─── Insights Query ───────────────────────────────────────────────────────────

export type { Insight };

/**
 * Generate and persist fresh insights for a project, then return them.
 * Always regenerates to ensure data is current.
 */
export async function getProjectInsights(projectId: string): Promise<Insight[]> {
  const db = getDb();

  try {
    // Generate fresh insights from scoring tables
    const insights = await generateInsights(db, projectId);

    // Persist them (replaces stale ones)
    if (insights.length > 0) {
      await persistInsights(db, insights, projectId);
    }

    return insights;
  } catch {
    // Fall back to loading persisted insights if generation fails
    return loadInsights(db, projectId);
  }
}

// ─── Velocity Score Query ─────────────────────────────────────────────────────

export type { VelocityResult };

/**
 * Compute the velocity score for a project.
 * Delegates to the engine's locked formula.
 */
export async function getVelocityScore(projectId: string): Promise<VelocityResult> {
  const db = getDb();
  return computeVelocityScore(db, projectId);
}

// ─── Coaching Insights Query ──────────────────────────────────────────────────

/**
 * Get coaching insights for a project.
 * Returns insights sorted by confidence, filtered to actionable ones first.
 * Optionally scoped to a task type.
 */
export async function getCoachingInsights(
  projectId: string,
  taskType?: string,
): Promise<Insight[]> {
  const db = getDb();

  try {
    const all = await generateInsights(db, projectId);
    const filtered = taskType
      ? all.filter((i) => i.insightType.includes(taskType) || i.description.includes(taskType))
      : all;
    // Actionable insights first, then by confidence
    return filtered.sort((a, b) => {
      if (a.actionable && !b.actionable) return -1;
      if (!a.actionable && b.actionable) return 1;
      return b.confidence - a.confidence;
    });
  } catch {
    return [];
  }
}

// ─── Toolkit Scoreboard Queries ───────────────────────────────────────────────

export interface AgentScoreRow {
  id: string;
  agentName: string;
  taskType: string;
  totalRuns: number;
  successCount: number;
  successRate: number;
  qualityScore: number;
  avgCostUsd: number;
  avgDurationSecs: number;
  lastUsed: string;
}

export interface SkillScoreRow {
  id: string;
  skillName: string;
  mode: string;
  taskType: string;
  totalRuns: number;
  successCount: number;
  successRate: number;
  qualityScore: number;
  lastUsed: string;
}

export interface HookScoreRow {
  id: string;
  hookName: string;
  sessionsPresent: number;
  totalRuns: number;
  successWithHook: number;
  effectivenessScore: number;
  lastUsed: string;
}

/**
 * Get agent scores for a project, sorted by quality score descending.
 */
export async function getProjectAgentScores(projectId: string): Promise<AgentScoreRow[]> {
  const db = getDb();

  const rows = await db
    .select()
    .from(agentScores)
    .where(eq(agentScores.projectId, projectId))
    .orderBy(desc(agentScores.qualityScore));

  return rows.map((r) => ({
    id: r.id,
    agentName: r.agentName,
    taskType: r.taskType,
    totalRuns: r.totalRuns,
    successCount: r.successCount,
    successRate: r.totalRuns > 0 ? r.successCount / r.totalRuns : 0,
    qualityScore: r.qualityScore,
    avgCostUsd: r.avgCostUsd,
    avgDurationSecs: r.avgDurationSecs,
    lastUsed: r.lastUsed,
  }));
}

/**
 * Get skill scores for a project, sorted by quality score descending.
 */
export async function getProjectSkillScores(projectId: string): Promise<SkillScoreRow[]> {
  const db = getDb();

  const rows = await db
    .select()
    .from(skillScores)
    .where(eq(skillScores.projectId, projectId))
    .orderBy(desc(skillScores.qualityScore));

  return rows.map((r) => ({
    id: r.id,
    skillName: r.skillName,
    mode: r.mode,
    taskType: r.taskType,
    totalRuns: r.totalRuns,
    successCount: r.successCount,
    successRate: r.totalRuns > 0 ? r.successCount / r.totalRuns : 0,
    qualityScore: r.qualityScore,
    lastUsed: r.lastUsed,
  }));
}

/**
 * Get hook scores for a project, sorted by effectiveness score descending.
 */
export async function getProjectHookScores(projectId: string): Promise<HookScoreRow[]> {
  const db = getDb();

  const rows = await db
    .select()
    .from(hookScores)
    .where(eq(hookScores.projectId, projectId))
    .orderBy(desc(hookScores.effectivenessScore));

  return rows.map((r) => ({
    id: r.id,
    hookName: r.hookName,
    sessionsPresent: r.sessionsPresent,
    totalRuns: r.totalRuns,
    successWithHook: r.successWithHook,
    effectivenessScore: r.effectivenessScore,
    lastUsed: r.lastUsed,
  }));
}

// ─── Today Summary Query ──────────────────────────────────────────────────────

export interface TodaySummary {
  sessionsToday: number;
  costToday: number | null;
  durationSecsToday: number;
  sessionsThisWeek: number;
  costThisWeek: number | null;
}

/**
 * Get today's and this week's session stats for a project.
 */
export async function getProjectTodaySummary(projectId: string): Promise<TodaySummary> {
  const db = getDb();

  const todayMidnight = todayMidnightIso();
  const weekAgo = sevenDaysAgo().toISOString();

  const [todayRow] = await db
    .select({
      count: sql<number>`count(*)`,
      cost: sql<number | null>`case when count(*) filter (where ${sessions.totalCost} is null) > 0 then null else coalesce(sum(${sessions.totalCost}), 0) end`,
      durationSecs: sql<number>`coalesce(sum(
        case
          when ${sessions.endedAt} is not null
          then (strftime('%s', ${sessions.endedAt}) - strftime('%s', ${sessions.startedAt}))
          else 0
        end
      ), 0)`,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.projectId, projectId),
        sql`${sessions.startedAt} >= ${todayMidnight}`,
      ),
    );

  const [weekRow] = await db
    .select({
      count: sql<number>`count(*)`,
      cost: sql<number | null>`case when count(*) filter (where ${sessions.totalCost} is null) > 0 then null else coalesce(sum(${sessions.totalCost}), 0) end`,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.projectId, projectId),
        sql`${sessions.startedAt} >= ${weekAgo}`,
      ),
    );

  return {
    sessionsToday: Number(todayRow?.count ?? 0),
    costToday: todayRow?.cost === null ? null : Number(todayRow?.cost ?? 0),
    durationSecsToday: Number(todayRow?.durationSecs ?? 0),
    sessionsThisWeek: Number(weekRow?.count ?? 0),
    costThisWeek: weekRow?.cost === null ? null : Number(weekRow?.cost ?? 0),
  };
}
