/**
 * Background ingestion worker — decoupled from page rendering.
 *
 * Design:
 * - Dedup is DB-backed (ingestion_record events) — survives restarts
 * - Scanner skips already-ingested files via skipSessionIds (no parsing wasted)
 * - Max BATCH_SIZE files parsed per cycle — gradual catch-up for historical data
 * - On restart: loads ingested IDs from DB, stat-checks all files, parses only new
 *
 * Dev-mode safe: uses globalThis flag to prevent double-start on hot-reload.
 */

import { eq, sql } from "drizzle-orm";
import {
  projects,
  events,
  runPhases,
  scanAllSessions,
  createSession,
  stampSessionRunId,
  recordTaskOutcome,
  recordEvent,
  computeSessionMetrics,
  recordAgentOutcome,
  recordSkillOutcome,
  recordHookOutcome,
  ingestSessionFacets,
} from "@arth/engine";
import type { SessionSnapshot } from "@arth/engine";
import type { ToolName } from "@arth/shared";
import { getDb } from "./db";

// ─── Constants ────────────────────────────────────────────────────────────────

const CYCLE_INTERVAL_MS = 60_000;
/** Max files to parse per cycle — prevents stack overflow on large projects */
const BATCH_SIZE = 5;

// ─── Heuristic success inference ─────────────────────────────────────────────

function inferSessionSuccess(session: SessionSnapshot): boolean {
  if (session.status === "failed") return false;
  const hasToolCalls = session.toolCalls > 2;
  const hasWrites = session.filesModified > 0;
  const hasResult = session.result.length > 20;

  if (
    session.taskType === "planning" ||
    session.taskType === "code-review" ||
    session.taskType === "research"
  ) {
    return hasToolCalls && hasResult;
  }
  if (session.tool === "codex-cli") {
    return hasToolCalls && hasResult;
  }
  return hasToolCalls && hasWrites;
}

// ─── Load ingested session IDs from DB (durable dedup) ───────────────────────

async function loadIngestedIds(): Promise<Set<string>> {
  const db = getDb();
  const rows = await db
    .select({ data: events.data })
    .from(events)
    .where(eq(events.type, "ingestion_record"));

  const ids = new Set<string>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.data) as { sessionId?: string };
      if (parsed.sessionId) ids.add(parsed.sessionId);
    } catch {
      // skip
    }
  }
  return ids;
}

// ─── Single ingestion cycle ──────────────────────────────────────────────────

async function runIngestionCycle(): Promise<void> {
  const db = getDb();

  const allProjects = await db.select().from(projects);
  if (allProjects.length === 0) return;

  // DB-backed dedup — survives restarts
  const alreadyIngested = await loadIngestedIds();

  let totalIngested = 0;

  for (const project of allProjects) {
    try {
      // Scanner skips already-ingested files (no stat, no parse) via skipSessionIds.
      // cutoffMs=0 means consider all files regardless of age.
      // maxFiles=BATCH_SIZE limits parsing to 5 files per cycle.
      // Over multiple cycles, the scanner works through the entire backlog.
      const snapshots = await scanAllSessions(project.path, {
        cutoffMs: 0,
        maxFiles: BATCH_SIZE,
        skipSessionIds: alreadyIngested,
      });

      const newCompleted = snapshots.filter((s) => s.status === "completed");

      if (newCompleted.length === 0) continue;

      for (const session of newCompleted) {
        const success = session.facets
          ? session.facets.outcome === "fully_achieved" ||
            session.facets.outcome === "mostly_achieved"
          : inferSessionSuccess(session);

        const metrics = computeSessionMetrics(session, project.path);
        const taskType = session.taskType as
          | "planning"
          | "implementation"
          | "testing"
          | "code-review"
          | "pr-creation"
          | "research"
          | "refactoring";

        // Compute real startedAt/endedAt from scanner snapshot
        const sessionStartedAt = session.startTime || new Date().toISOString();
        const sessionEndMs = new Date(sessionStartedAt).getTime() + session.elapsedSecs * 1000;
        const sessionEndedAt = new Date(sessionEndMs).toISOString();

        // #97: pass the JSONL session UUID as the canonical sessions_v1.id so
        // it aligns with what spans/traces/session_segments use. createSession
        // is idempotent (ON CONFLICT DO NOTHING) so re-ingestion is safe.
        const engineSessionId = await createSession(db, {
          id: session.sessionId,
          projectId: project.id,
          tool: session.tool as ToolName,
          status: "completed",
          startedAt: sessionStartedAt,
          endedAt: sessionEndedAt,
          totalCost: session.costUsd,
        });

        // #80 fix: Link sessions_v1.run_id via run_phases.session_id.
        // The Stop hook stamps run_phases.session_id with the JSONL session UUID.
        // Look up the run that owns this JSONL session and stamp sessions_v1.run_id.
        // Two paths checked in order:
        //   1. run_phases.session_id = JSONL session UUID (stamped by Stop hook)
        //   2. session.runId from parser (extracted from <arth_run_id> prompt marker)
        try {
          let resolvedRunId: string | null = session.runId ?? null;
          if (!resolvedRunId) {
            const [phase] = await db
              .select({ runId: runPhases.runId })
              .from(runPhases)
              .where(eq(runPhases.sessionId, session.sessionId))
              .limit(1);
            resolvedRunId = phase?.runId ?? null;
          }
          if (resolvedRunId) {
            await stampSessionRunId(db, engineSessionId, resolvedRunId);
          }
        } catch {
          // Non-fatal — session is still ingested without run linkage
        }

        // Codex turn completion is not independent quality evidence.
        if (session.tool !== "codex-cli" && session.costUsd !== null) await recordTaskOutcome(db, {
          tool: session.tool as ToolName,
          taskType,
          projectId: project.id,
          success,
          reverted: metrics.reverted,
          costUsd: session.costUsd,
          durationSecs: session.elapsedSecs,
          gatesPassed: metrics.gatesPassed,
          gatesTotal: metrics.gatesTotal,
        });

        const uniqueAgents = [
          ...new Set(
            session.workflow
              .filter((w) => w.type === "agent")
              .map((a) => a.name),
          ),
        ];
        const uniqueSkills = [
          ...new Set(
            session.workflow
              .filter((w) => w.type === "skill")
              .map((s) => s.name),
          ),
        ];
        const uniqueHooks = [
          ...new Set(
            session.workflow
              .filter((w) => w.type === "hook")
              .map((h) => h.name),
          ),
        ];

        for (const agentName of uniqueAgents) {
          await recordAgentOutcome(db, {
            agentName,
            taskType,
            projectId: project.id,
            success,
            reverted: metrics.reverted,
            costUsd: (session.costUsd ?? 0) / Math.max(uniqueAgents.length, 1),
            durationSecs:
              session.elapsedSecs / Math.max(uniqueAgents.length, 1),
            gatesPassed: metrics.gatesPassed,
            gatesTotal: metrics.gatesTotal,
          });
        }

        for (const skillName of uniqueSkills) {
          await recordSkillOutcome(db, {
            skillName,
            mode: "guided",
            taskType,
            projectId: project.id,
            success,
          });
        }

        for (const hookName of uniqueHooks) {
          await recordHookOutcome(db, {
            hookName,
            projectId: project.id,
            sessionPresent: true,
            sessionSuccess: success,
          });
        }

        if (session.facets) {
          await ingestSessionFacets(db, {
            sessionId: session.sessionId,
            projectId: project.id,
            outcome: session.facets.outcome,
            sessionType: session.facets.session_type,
            claudeHelpfulness: session.facets.claude_helpfulness,
            briefSummary: session.facets.brief_summary,
            underlyingGoal: session.facets.underlying_goal,
            primarySuccess: session.facets.primary_success,
            goalCategories: session.facets.goal_categories,
            frictionCounts: session.facets.friction_counts,
            satisfactionCounts: session.facets.user_satisfaction_counts,
          });
        }

        await recordEvent(db, {
          sessionId: engineSessionId,
          type: "ingestion_record",
          data: {
            sessionId: session.sessionId,
            tool: session.tool,
            taskType,
            gates: metrics.gates,
            reverted: metrics.reverted,
            revertEvidence: metrics.revertEvidence,
            hasFacets: !!session.facets,
            agentsScored: uniqueAgents,
            skillsScored: uniqueSkills,
            hooksScored: uniqueHooks,
            ingestedAt: new Date().toISOString(),
          },
        });

        // Update in-memory set so subsequent projects in this cycle benefit
        alreadyIngested.add(session.sessionId);
        totalIngested++;
      }
    } catch (err) {
      console.error(
        `[ingestion-worker] Error for project ${project.name}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  if (totalIngested > 0) {
    console.log(`[ingestion-worker] Ingested ${totalIngested} new session(s)`);
  }
}

// ─── Worker lifecycle ────────────────────────────────────────────────────────

type IngestionGlobal = typeof globalThis & { __arthIngestionStarted?: boolean };

export function startWorker(): void {
  const g = globalThis as IngestionGlobal;
  if (g.__arthIngestionStarted) return;
  g.__arthIngestionStarted = true;

  console.log("[ingestion-worker] Starting background ingestion (60s interval)");

  const safeCycle = () => {
    runIngestionCycle().catch((err) =>
      console.error(
        "[ingestion-worker] Cycle failed:",
        err instanceof Error ? err.message : err,
      ),
    );
  };

  // First cycle after server finishes startup
  setTimeout(safeCycle, 5_000);
  setInterval(safeCycle, CYCLE_INTERVAL_MS);
}
