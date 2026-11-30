import { eq } from "drizzle-orm";
import { sessions } from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import type { RunStatus } from "../repo.js";
import type { RunnerContext, RunnerDeps } from "./types.js";

// ─── OTel bridge flush ────────────────────────────────────────────────────────

/**
 * #97: flush the run's OTel bridge to the database. Idempotent — safe to call
 * even if the bridge wasn't created (e.g., feature flag disabled or no
 * session_id was ever observed). After flushing, the bridge is removed from
 * the map so a re-run with the same id starts fresh.
 */
export async function flushOtelBridge(
  runId: string,
  runStatus: "completed" | "failed" | "cancelled",
  costUsd: number,
  ctx: RunnerContext,
  db: EngineDb | undefined,
): Promise<void> {
  const bridge = ctx.otelBridges.get(runId);
  if (!bridge) return;
  if (!db) {
    ctx.otelBridges.delete(runId);
    return;
  }
  try {
    await bridge.flush(db, { runStatus, costUsd });
  } catch (err) {
    // Never let bridge failure block run termination — log and continue.
    // The OTel-native pipeline is unaffected.
    // eslint-disable-next-line no-console
    console.error(`[orchestrate-otel-bridge] flush failed for ${runId}:`, err);
  } finally {
    ctx.otelBridges.delete(runId);
  }
}

// ─── Run termination ──────────────────────────────────────────────────────────

export async function terminateRun(
  runId: string,
  status: "completed" | "failed" | "cancelled",
  reason: string,
  ctx: RunnerContext,
  deps: Pick<RunnerDeps, "repo" | "bus" | "db">,
): Promise<void> {
  // #84: Use CAS so a concurrent cancel/completion doesn't overwrite a terminal status.
  // Active statuses that can transition to any terminal state.
  const activeStatuses: RunStatus[] = [
    "queued", "planning", "running", "paused", "awaiting_user", "awaiting_gate",
  ];
  const updated = await deps.repo.compareAndSetRunStatus(runId, activeStatuses, status);
  if (updated) {
    // Update endedAt separately only when we actually transitioned
    await deps.repo.updateRunStatus(runId, status, { endedAt: new Date() });
  }
  // Always close open questions on terminal transition — even when CAS lost
  // the race, the questions belong to a now-dead run and rendering them is wrong.
  void deps.repo.cancelOpenQuestionsForRun(runId).catch(() => {});
  // #97: sweep terminal status onto every sessions_v1 row owned by this run.
  // onSessionId writes rows as 'active'; without this they'd stay active in
  // the Hub even after the run ends.
  if (deps.db) {
    const sessionStatus = status === "completed" ? "completed" : "errored";
    const endedAtIso = new Date().toISOString();
    try {
      await deps.db
        .update(sessions)
        .set({ status: sessionStatus, endedAt: endedAtIso })
        .where(eq(sessions.runId, runId));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[orchestrate] failed to sweep sessions_v1 terminal status for ${runId}:`, err);
    }
  }
  // #97: flush OTel bridge — write trace, spans, segment to DB
  await flushOtelBridge(runId, status, 0, ctx, deps.db);
  deps.bus.publish({
    type: "run.terminal",
    runId,
    status,
    reason,
    costUsd: 0,
  });
}
