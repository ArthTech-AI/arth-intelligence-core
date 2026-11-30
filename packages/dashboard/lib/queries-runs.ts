/**
 * queries-runs.ts — server-side query helpers for the orchestrate tab.
 *
 * Mirrors the pattern of lib/queries.ts. Calls engine repo directly —
 * no HTTP roundtrip. Used by server components and RSC pages.
 *
 * Rule (AD-7 / M10): import only from @arth/engine; never from engine dist/*.
 */

import { promises as fs } from "node:fs";
import { sql } from "drizzle-orm";
import type { RunRow, RunPhaseRow, RunQuestionRow, RunNarrationRow } from "@arth/engine";
import { ACTIVE_STATUSES, COMPLETED_STATUSES } from "@arth/engine";
import { getRunsRepo } from "@/lib/runs-runtime";
import { getDb } from "@/lib/db";
import { utcIso } from "@/lib/db-time";
import { findPlanPath } from "@/lib/plan-paths";
import type { PhaseFlagRegistry, FlagDefinition } from "@/components/runs/flag-picker";
import type { DbPhase } from "@/components/runs/run-tokens";
import type { RedTeamFinding } from "@/components/runs/redteam-gate";
import type { ShipSummary } from "@/components/runs/ship-gate";

// ─── Types ────────────────────────────────────────────────────────────────────

export type { RunRow, RunPhaseRow, RunQuestionRow, RunNarrationRow };

export interface RunDetail {
  run: RunRow;
  phases: RunPhaseRow[];
  openQuestions: RunQuestionRow[];
  lastNarration: RunNarrationRow | null;
  /** Ship summary derived from the latest ship-phase data (undefined if unavailable). */
  shipSummary?: ShipSummary;
  /**
   * Red-team findings parsed from auxiliary narration rows.
   * TODO(Phase 5): once redteam_findings table exists, replace this with a direct query.
   * For now, returns [] — structured finding storage is deferred.
   */
  redTeamFindings: RedTeamFinding[];
  /** Raw plan markdown from disk, or undefined if not yet written or not applicable. */
  planMarkdown?: string;
  /**
   * Flag registry for phases in this run's bundle.
   * TODO(Phase 5): populate from run's installed bundle manifest via FlagRegistry.getFlags().
   * For now, returns [] — flag registry wiring into queries is deferred.
   */
  flagRegistry: PhaseFlagRegistry[];
  /** Distinct phase names present in the plan (for FlagPicker EC-J filter). */
  presentPhases: DbPhase[];
  /** Last 200 narration rows (ASC order) for terminal-run revisits. */
  recentNarration: RunNarrationRow[];
}

// ─── Queries ──────────────────────────────────────────────────────────────────

/**
 * Get all runs for a project, optionally filtered by status group.
 * Used by the run-list component and the orchestrate tab page.
 */
export async function getRunsForProject(
  projectId: string,
  status?: "active" | "completed" | "all",
  limit = 50
): Promise<RunRow[]> {
  const repo = getRunsRepo();

  const statuses =
    status === "active"
      ? ([...ACTIVE_STATUSES] as string[])
      : status === "completed"
      ? ([...COMPLETED_STATUSES] as string[])
      : undefined;

  // RunStatus[] cast is safe — values match the DB enum
  const rows = await repo.listRunsByProject(
    projectId,
    statuses as Parameters<typeof repo.listRunsByProject>[1],
    limit
  );

  // Sort newest-first (engine repo returns ASC by default).
  // Active runs are pinned at the top within newest-first order (#28).
  const activeSet = new Set<string>(ACTIVE_STATUSES as unknown as string[]);
  return rows.sort((a: RunRow, b: RunRow) => {
    const aActive = activeSet.has(a.status) ? 0 : 1;
    const bActive = activeSet.has(b.status) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    const aMs = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(String(a.createdAt)).getTime();
    const bMs = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(String(b.createdAt)).getTime();
    return bMs - aMs;
  });
}

/**
 * Get full detail for a single run, including extended fields for the orchestrate tab.
 *
 * Extended fields (HIGH #6):
 * - shipSummary: undefined until Phase 5 adds structured ship artifact storage
 * - redTeamFindings: [] until Phase 5 adds redteam_findings table
 * - planMarkdown: read from disk via safe path; undefined on error
 * - flagRegistry: [] until Phase 5 wires run bundle → FlagRegistry.getFlags()
 * - presentPhases: derived from phases
 * - recentNarration: last 200 rows for terminal-run revisits
 */
export async function getRunDetail(runId: string): Promise<RunDetail | null> {
  const repo = getRunsRepo();

  const run = await repo.getRun(runId);
  if (!run) return null;

  const [phases, openQuestions, recentNarration] = await Promise.all([
    repo.listPhasesByRun(runId),
    repo.listOpenQuestions(runId),
    repo.listNarrationFromSeq(runId, 0, 200),
  ]);

  const lastNarration = recentNarration[recentNarration.length - 1] ?? null;

  // ─── planMarkdown ─────────────────────────────────────────────────────────
  // Read from disk using the safe path helper. Returns undefined on any error
  // (file not yet written, invalid feature_name, path traversal, etc.).
  let planMarkdown: string | undefined;
  const options = (run.options ?? {}) as Record<string, unknown>;
  const featureName = typeof options["feature_name"] === "string" ? options["feature_name"] : null;
  const projectPath = typeof options["project_path"] === "string" ? options["project_path"] : null;
  if (featureName && projectPath) {
    try {
      const planPath = await findPlanPath(projectPath, featureName);
      if (planPath) {
        planMarkdown = await fs.readFile(planPath, "utf8");
      }
    } catch {
      // File not found, invalid name, or traversal attempt — all non-fatal
      planMarkdown = undefined;
    }
  }

  // ─── redTeamFindings ──────────────────────────────────────────────────────
  // TODO(Phase 5): query redteam_findings table once it exists.
  // For now, attempt to parse auxiliary narration rows with subtype='redteam_finding'.
  // This is a best-effort extraction — structured storage is deferred.
  const redTeamFindings: RedTeamFinding[] = [];
  for (const row of recentNarration) {
    if (row.kind === "auxiliary") {
      const payload = row.payload as Record<string, unknown>;
      if (payload && payload["subtype"] === "redteam_finding") {
        try {
          const f = payload["finding"] as Record<string, unknown>;
          if (f && typeof f["id"] === "string" && typeof f["title"] === "string") {
            redTeamFindings.push({
              id: f["id"] as string,
              title: f["title"] as string,
              description: typeof f["description"] === "string" ? f["description"] : "",
              severity: (f["severity"] as RedTeamFinding["severity"]) ?? "LOW",
              disposition: (f["disposition"] as RedTeamFinding["disposition"]) ?? "OPEN",
              file: typeof f["file"] === "string" ? f["file"] : null,
              line: typeof f["line"] === "number" ? f["line"] : null,
            });
          }
        } catch {
          // Malformed auxiliary row — skip
        }
      }
    }
  }

  // ─── shipSummary ──────────────────────────────────────────────────────────
  // TODO(Phase 5): derive from ship-phase artifact or ship_summary JSON column.
  // For now return undefined.
  const shipSummary: ShipSummary | undefined = undefined;

  // ─── flagRegistry ─────────────────────────────────────────────────────────
  // TODO(Phase 5): import FlagRegistry from @arth/engine, load bundle manifest,
  // and call getFlags() per phase to build PhaseFlagRegistry[].
  // For now return [] — flag picker is reachable but shows no flags until wired.
  const flagRegistry: PhaseFlagRegistry[] = [];

  // ─── presentPhases ────────────────────────────────────────────────────────
  // Distinct phase names present in the plan, for FlagPicker EC-J filter.
  const seenPhases = new Set<string>();
  const presentPhases: DbPhase[] = [];
  for (const p of phases) {
    if (!seenPhases.has(p.phase)) {
      seenPhases.add(p.phase);
      presentPhases.push(p.phase as DbPhase);
    }
  }

  return {
    run,
    phases,
    openQuestions,
    lastNarration,
    shipSummary,
    redTeamFindings,
    planMarkdown,
    flagRegistry,
    presentPhases,
    recentNarration,
  };
}

/**
 * Get the currently active run for a project, if any.
 * Used by run-composer to disable "Start Planning" when a run is already active.
 * Returns null if no active run exists.
 */
export async function getActiveRunForProject(projectId: string): Promise<RunRow | null> {
  const repo = getRunsRepo();
  const rows = await repo.listRunsByProject(
    projectId,
    [...ACTIVE_STATUSES] as Parameters<typeof repo.listRunsByProject>[1],
    1
  );

  return rows[0] ?? null;
}

// ─── Type mapping helpers (exported for tests) ────────────────────────────────

/**
 * Map SkillFlag[] from engine bundle manifest to PhaseFlagRegistry format.
 * Used when Phase 5 wires the FlagRegistry — exported for testability.
 */
export function mapSkillFlagsToRegistry(
  phase: DbPhase,
  flags: Array<{ name: string; type: string; description?: string; choices?: string[]; conflictsWith?: string[] }>
): PhaseFlagRegistry {
  return {
    phase,
    flags: flags.map((f): FlagDefinition => ({
      name: f.name,
      description: f.description ?? "",
      type: f.type === "choice" ? "radio" : "boolean",
      conflictsWith: f.conflictsWith,
    })),
  };
}

// ─── Hub-level cross-project queries ─────────────────────────────────────────

/**
 * Lightweight session reference for status banner.
 */
export interface LatestSessionRef {
  sessionId: string;
  startedAt: string;
}

/**
 * Get the most recent session (by startedAt) for a project.
 * Returns null if the project has no ingested sessions.
 */
export async function getLatestSessionForProject(
  projectId: string,
): Promise<LatestSessionRef | null> {
  const db = getDb();

  // Use typed generic execute — drizzle postgres.js driver returns T[] directly.
  const rows = await db.execute<{ id: string; started_at: string }>(
    sql`SELECT id, started_at FROM sessions_v1 WHERE project_id = ${projectId} ORDER BY started_at DESC LIMIT 1`
  );

  const row = rows[0];
  if (!row?.id || !row?.started_at) return null;

  return { sessionId: row.id, startedAt: utcIso(row.started_at) ?? row.started_at };
}

/**
 * Distinct projects that have at least one cloud calibrate/planning run, derived
 * from the runs table directly. The Knowledge lens uses this instead of the session
 * picker (getProjectsForPicker), which path-filters test fixtures and would hide a
 * real cloud run whose local path happens to look test-like (e.g. /tmp/...). We do
 * exclude unit-test fixture project ids (proj_test_*), which aren't real projects.
 */
/**
 * The Hub session linked to a run (sessions_v1.run_id), for the run→Observability
 * cross-link. In-process runs carry sessionId on their phases; cloud runs don't
 * (the remote bridge stamps the link on sessions_v1 instead), so the run page falls
 * back to this.
 */
export async function getObservabilitySessionForRun(runId: string): Promise<string | null> {
  const db = getDb();
  const rows = await db.execute<{ id: string }>(
    sql`SELECT id FROM sessions_v1 WHERE run_id = ${runId} ORDER BY started_at DESC LIMIT 1`
  );
  return rows[0]?.id ?? null;
}

/**
 * Distinct sub-agent names that ran in a run, keyed by the arth.run_id span
 * attribute (robust to the run↔session link). Used to enrich the planning digest
 * with "which agents took part". Best-effort — returns [] if telemetry is absent.
 */
export async function getRunAgentNames(runId: string): Promise<string[]> {
  const db = getDb();
  const rows = await db.execute<{ name: string }>(
    sql`SELECT DISTINCT sp.agent_name AS name
        FROM spans sp
        WHERE sp.attributes->>'arth.run_id' = ${runId}
          AND sp.agent_name IS NOT NULL AND sp.agent_name <> ''
        ORDER BY sp.agent_name
        LIMIT 40`
  );
  return rows.map((r) => r.name);
}

export interface RunQAItem {
  question: string;
  answer: string | null;
  multiSelect: boolean | null;
  answered: boolean;
}

/**
 * All interactive Q&A for a run (question + the answer given), oldest-first. Used to
 * surface the cloud run's AskUserQuestion exchanges in the Observability story — they
 * never appear as spans (canUseTool short-circuits the tool), so the story has no other
 * source for them.
 */
export async function getRunQandA(runId: string): Promise<RunQAItem[]> {
  const db = getDb();
  const rows = await db.execute<{ question: string; answer: string | null; multi_select: boolean | null; answered_at: string | null }>(
    sql`SELECT question, answer, multi_select, answered_at
        FROM run_questions WHERE run_id = ${runId} ORDER BY asked_at ASC`
  );
  return rows.map((r) => ({
    question: r.question,
    answer: r.answer,
    multiSelect: r.multi_select,
    answered: r.answered_at != null,
  }));
}

/**
 * The run's native cost (USD) — sum of traces.cost_usd for the run's session(s),
 * keyed by the arth.run_id span attribute (robust to the run↔session link not being
 * stamped yet). The cloud sandbox reports costUsd=0 in /complete (it can't compute
 * it), but Claude's native cost.usage metrics land in traces.cost_usd — this recovers
 * the real cost so the run row + Orchestrate list show it (not $0).
 */
export async function getRunNativeCostUsd(runId: string): Promise<number | null> {
  const db = getDb();
  const rows = await db.execute<{ cost: string | null }>(
    sql`SELECT CASE WHEN COUNT(*) = 0 OR COUNT(*) FILTER (WHERE t.cost_usd IS NULL) > 0
                    THEN NULL ELSE SUM(t.cost_usd) END::float8 AS cost
        FROM traces t
        WHERE t.attributes->>'arth.run_id' = ${runId} OR t.session_id IN (
          SELECT DISTINCT sp.attributes->>'session.id'
          FROM spans sp
          WHERE sp.attributes->>'arth.run_id' = ${runId}
            AND sp.attributes ? 'session.id'
        )`
  );
  return rows[0]?.cost == null ? null : Number(rows[0].cost);
}

export async function getCloudRunProjects(): Promise<{ id: string; name: string }[]> {
  const db = getDb();
  const rows = await db.execute<{ id: string; name: string }>(
    sql`SELECT DISTINCT r.project_id AS id, COALESCE(p.name, r.project_id) AS name
        FROM runs r
        LEFT JOIN projects p ON p.id = r.project_id
        WHERE r.options->>'kind' IN ('cloud-calibrate','cloud-planning')
          AND r.project_id IS NOT NULL
          AND r.project_id NOT LIKE 'proj_test_%'`
  );
  return rows.map((r) => ({ id: r.id, name: r.name ?? r.id })).filter((r) => !!r.id);
}

/**
 * Row shape for cross-project run list. Plain-string dates (ISO) instead of
 * Date instances so the row serializes cleanly across the RSC boundary —
 * passing Date instances to client components produces a hydration mismatch
 * that surfaced as raw epoch numbers in the UI on first render.
 */
export interface CrossProjectRunRow {
  id: string;
  projectId: string;
  projectName: string;
  goal: string;
  status: RunRow["status"];
  harness: string;
  currentPhaseId: string | null;
  shipGateConfirmed: boolean;
  costUsd: number | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Get recent runs across ALL projects, ordered by created_at DESC.
 * Joins with projects table to include projectName.
 *
 * @param limit - Max rows (default 50).
 * @param statusFilter - Comma-separated status filter, or undefined for all.
 */
type RawRunProjectRow = {
  id: string;
  project_id: string;
  goal: string;
  status: string;
  harness: string | null;
  current_phase_id: string | null;
  options: Record<string, unknown> | null;
  replanned_from: string | null;
  ship_gate_confirmed: boolean | number;
  ship_gate_locked_at: string | null;
  cost_usd: number | string | null;
  idempotency_key: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
  project_name: string;
};

export async function getRecentRunsAcrossProjects(
  limit = 50,
  statusFilter?: "active" | "completed" | "all",
): Promise<CrossProjectRunRow[]> {
  const db = getDb();

  const statuses: string[] | undefined =
    statusFilter === "active"
      ? [...ACTIVE_STATUSES]
      : statusFilter === "completed"
      ? [...COMPLETED_STATUSES]
      : undefined;

  const rows = await db.execute<RawRunProjectRow>(
    sql`
      SELECT
        r.id,
        r.project_id,
        r.goal,
        r.status,
        r.harness,
        r.current_phase_id,
        r.options,
        r.replanned_from,
        r.ship_gate_confirmed,
        r.ship_gate_locked_at,
        r.cost_usd,
        r.idempotency_key,
        r.started_at,
        r.ended_at,
        r.created_at,
        r.updated_at,
        p.name AS project_name
      FROM runs r
      JOIN projects p ON p.id = r.project_id
      ${statuses && statuses.length > 0
        ? sql`WHERE r.status IN (${sql.join(statuses.map(s => sql`${s}`), sql`, `)})`
        : sql``
      }
      ORDER BY
        CASE WHEN r.status IN (${sql.join([...ACTIVE_STATUSES].map(s => sql`${s}`), sql`, `)}) THEN 0 ELSE 1 END,
        r.created_at DESC
      LIMIT ${limit}
    `
  );

  // Coerce Postgres timestamp strings into ISO so the RSC boundary serializes
  // them as plain strings (not Date — which Next.js doesn't auto-serialize).
  // utcIso interprets tz-naive DB strings as UTC regardless of server tz.
  const toIso = utcIso;

  return rows.map((r): CrossProjectRunRow => ({
    id: r.id,
    projectId: r.project_id,
    projectName: r.project_name ?? "",
    goal: r.goal,
    status: r.status as RunRow["status"],
    harness: r.harness ?? "claude-code",
    currentPhaseId: r.current_phase_id ?? null,
    shipGateConfirmed: Boolean(r.ship_gate_confirmed),
    costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
    startedAt: toIso(r.started_at),
    endedAt: toIso(r.ended_at),
    createdAt: toIso(r.created_at) ?? new Date().toISOString(),
    updatedAt: toIso(r.updated_at) ?? new Date().toISOString(),
  }));
}

/**
 * Count active runs across all projects.
 * Used by the sidebar nav badge.
 */
export async function getActiveRunCountAcrossProjects(): Promise<number> {
  const db = getDb();

  const rows = await db.execute<{ cnt: string | number }>(
    sql`SELECT COUNT(*) AS cnt FROM runs WHERE status IN (${sql.join(
      [...ACTIVE_STATUSES].map(s => sql`${s}`),
      sql`, `,
    )})`
  );

  return Number(rows[0]?.cnt ?? 0);
}
