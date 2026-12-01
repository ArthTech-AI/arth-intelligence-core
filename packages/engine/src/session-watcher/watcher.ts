/**
 * Session-watcher — polls ~/.claude/projects/**\/*.jsonl and synthesizes spans
 * for sessions the toolkit hook didn't already cover.
 *
 * Lifecycle:
 *   start({ db, rootDir, pollMs, getLabel }) → returns { stop() }
 *
 * Per tick:
 *   1. Recursively list *.jsonl files under rootDir.
 *   2. For each file:
 *      a. Look up its row in session_watcher_offsets. Skip if status='skipped_toolkit_owns'.
 *      b. If new file: derive sessionId from filename, check toolkit ownership
 *         (spans table has a row with this session_id from service=claude-agents?).
 *         If yes → mark skipped, never touch again. Don't trash the user's run.
 *      c. Read bytes from byte_offset → EOF. Parse JSONL lines.
 *      d. Map to OTLP body via jsonl-mapper.
 *      e. Hand the body to persistNormalized (in-process, no HTTP).
 *      f. Update byte_offset.
 *
 * Idempotency:
 *   - Span IDs are deterministic hashes of (sessionId, message uuid / tool_use id).
 *     ON CONFLICT DO NOTHING in persistNormalized means re-processing the same
 *     bytes is a no-op.
 *   - Byte offsets are best-effort; a crash mid-write doesn't corrupt anything
 *     because of the ID determinism above.
 *
 * Toolkit dedup:
 *   - Per session, look up `service_name='claude-agents'` in metrics OR any span
 *     with that session_id whose trace's attributes show toolkit ownership.
 *     Matches at session granularity, not span — toolkit and watcher never co-emit.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { basename, extname } from "node:path";
import { sql, eq } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import {
  sessionWatcherOffsets,
  metrics as metricsTable,
  projects as projectsTable,
  sessions as sessionsTable,
} from "../state/schema.js";
import {
  mapJsonlToOtlp,
  buildAutoExperimentTag,
  deriveContext,
  type JsonlEntry,
  type AutoExperimentMode,
} from "./jsonl-mapper.js";
import { normalizeOtlpBody } from "../ingestion/otlp-normalize.js";
import { canonicalProjectId, normalizeGitRemoteSlug } from "@arth/shared";
import { flushPendingCostClassifications } from "../ingestion/persist.js";
import { ingestRecords, backfillTurnFacts, loadTurnFacts, TURN_FACTS_BACKFILL_DAYS } from "../run-explorer/turn-facts.js";
import { listPriceUsd } from "../run-explorer/read-model.js";

const DEFAULT_POLL_MS = 5_000;

export interface SessionWatcherDeps {
  db: EngineDb;
  /** Function that takes an OTLP body and persists it. Pass the same `persistNormalized` the server uses. */
  persistFn: (db: EngineDb, normalized: ReturnType<typeof normalizeOtlpBody>) => Promise<void>;
}

export interface SessionWatcherOptions {
  rootDir: string;          // e.g. "/host-claude-projects" inside container
  pollMs?: number;
  /** Optional logger; defaults to console. */
  log?: (msg: string) => void;
  /** Optional cap on files with NEW BYTES processed per tick. Files whose
   *  offset hasn't moved (i.e. just touch lastSeenAt) don't count — checking
   *  them is cheap so we can scan the whole tree every tick without burning a
   *  budget. Defaults to 1000. */
  maxFilesPerTick?: number;
}

export interface SessionWatcher {
  stop: () => Promise<void>;
  runOnce: () => Promise<{ filesProcessed: number; spansEmitted: number; sessionsSkipped: number }>;
}

interface FileTickResult {
  spansEmitted: number;
  skipped: boolean;
}

// ─── File enumeration ─────────────────────────────────────────────────────────

async function* walkJsonl(root: string): AsyncGenerator<string> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(root, name);
    let s;
    try {
      s = await stat(full);
    } catch {
      continue;
    }
    if (s.isDirectory()) {
      yield* walkJsonl(full);
    } else if (s.isFile() && extname(name) === ".jsonl") {
      yield full;
    }
  }
}

// ─── Toolkit ownership check ─────────────────────────────────────────────────

/**
 * Returns true if the toolkit hook already wrote SPANS for this session.
 * Watcher skips the session in that case so we never compete.
 *
 * Prior version checked `metrics.service_name='claude-agents'` — too eager.
 * Toolkit emits a metric heartbeat for many sessions where the span-emit step
 * later failed (e.g. spans piled in /tmp/.../spans.jsonl.retry). Result:
 * watcher would skip, no spans landed, dashboard rendered metric-only stub
 * with no DAG. Now we only skip when ACTUAL spans exist with the toolkit's
 * service.name on their parent trace.
 */
async function isToolkitOwned(db: EngineDb, sessionId: string): Promise<boolean> {
  const rows = await db.execute<{ n: number }>(sql`
    SELECT 1 AS n FROM traces t
    WHERE t.session_id = ${sessionId}
      AND t.attributes->>'service.name' = 'claude-agents'
      AND EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = t.trace_id)
    LIMIT 1
  `);
  return Array.from(rows).length > 0;
}

// ─── Session id extraction from filename ─────────────────────────────────────
// CC writes one file per session as <session-id>.jsonl. The session-id is also
// embedded in every entry's `sessionId` field, so this is just a fast-path —
// real source of truth is the JSON itself.

function sessionIdFromFilename(filePath: string): string {
  const fname = basename(filePath, ".jsonl");
  return fname;
}

// ─── Resource attrs derivation from existing metric rows ─────────────────────
// Watcher doesn't know the env at session-launch time. It pulls
// `arth.experiment` and `project.name` from any metric row CC native OTEL
// already emitted for this session.

async function pullResourceAttrs(db: EngineDb, sessionId: string): Promise<Record<string, string>> {
  const rows = await db.execute<{ key: string; val: string | null }>(sql`
    SELECT k AS key, MAX(v) AS val FROM (
      SELECT 'arth.experiment'::text AS k, attributes->>'arth.experiment' AS v
      FROM metrics
      WHERE session_id_attr = ${sessionId}
      UNION ALL
      SELECT 'project.name'::text, attributes->>'project.name'
      FROM metrics
      WHERE session_id_attr = ${sessionId}
      UNION ALL
      SELECT 'project.cwd'::text, attributes->>'project.cwd'
      FROM metrics
      WHERE session_id_attr = ${sessionId}
    ) s
    GROUP BY k
  `);
  const out: Record<string, string> = {};
  for (const r of rows as unknown as Array<{ key: string; val: string | null }>) {
    if (r.val) out[r.key] = r.val;
  }
  return out;
}

// ─── Read JSONL slice (from offset to EOF) ───────────────────────────────────

async function readEntriesFromOffset(filePath: string, offset: bigint): Promise<{
  newOffset: bigint;
  entries: JsonlEntry[];
}> {
  const buf = await readFile(filePath);
  if (BigInt(buf.byteLength) <= offset) {
    return { newOffset: offset, entries: [] };
  }
  const slice = buf.subarray(Number(offset));
  const lines = slice.toString("utf8").split("\n");
  const entries: JsonlEntry[] = [];
  // Find the last complete newline-terminated boundary so a partial trailing
  // write doesn't get half-parsed.
  let consumedBytes = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    consumedBytes += Buffer.byteLength(line, "utf8") + 1; // +1 for \n
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as JsonlEntry);
    } catch {
      // tolerate one malformed line; skip
    }
  }
  return { newOffset: offset + BigInt(consumedBytes), entries };
}

// ─── Project + session upsert (Hub display fix) ──────────────────────────────
// Hub's project list joins `projects.id ↔ sessions_v1.project_id` (both
// basename-keyed). Watcher must create both rows or the session shows as
// `#<id>` in the Hub. Both inserts use ON CONFLICT DO NOTHING so any later
// toolkit write (RunRunner.onSessionId via createSession) wins silently —
// toolkit hot path is never touched, never blocked.
//
// Project id derivation (#112): git-remote slug (lowercased owner/repo) when
// `<cwd>/.git/config` is readable, else basename(cwd) — the same
// `canonicalProjectId` every other writer uses, so all key spaces agree.
// If two real remote-less projects share a basename they collide into one
// project row — that's already the toolkit's behavior today.

const gitRemoteCache = new Map<string, string | null>();

/** Best-effort `origin` remote slug from <cwd>/.git/config; null when the
 * directory isn't a readable git repo (engine in a container, bare id, …). */
async function gitRemoteSlugFromCwd(cwd: string): Promise<string | null> {
  if (!cwd.startsWith("/")) return null;
  const cached = gitRemoteCache.get(cwd);
  if (cached !== undefined) return cached;
  let slug: string | null = null;
  try {
    const config = await readFile(join(cwd, ".git", "config"), "utf8");
    // First url under [remote "origin"], else the first url anywhere.
    const origin = config.match(/\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/);
    const anyUrl = origin ?? config.match(/\burl\s*=\s*(\S+)/);
    slug = normalizeGitRemoteSlug(anyUrl?.[1] ?? null);
  } catch {
    slug = null;
  }
  gitRemoteCache.set(cwd, slug);
  return slug;
}

async function upsertProjectFromCwd(
  db: EngineDb,
  cwd: string,
): Promise<string | null> {
  const gitRemote = await gitRemoteSlugFromCwd(cwd);
  const id = canonicalProjectId({ gitRemote, cwd });
  if (!id) return null;
  const nowIso = new Date().toISOString();
  try {
    await db
      .insert(projectsTable)
      .values({
        id,
        name: id,
        path: cwd,
        gitRemote,
        config: "{}",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoNothing({ target: projectsTable.id });
    return id;
  } catch {
    // Non-fatal: span emission still proceeds without project row.
    return null;
  }
}

interface SessionTimes {
  startedAt: string | null;
  endedAt: string | null;
}

/**
 * Insert or refresh the Hub-visible sessions_v1 row. The watcher ticks many
 * times per session (each tick sees only the entries since the last offset, and
 * subagent files arrive in any order), so on conflict the row is WIDENED:
 * started_at only moves earlier, ended_at only later, and total_cost is replaced
 * by the session's current rate-card total (`totalCost`), i.e. the Turns
 * headline (#296: ON CONFLICT DO NOTHING froze total_cost at 0 and ended_at at
 * the first scan).
 *
 * Refreshed: every finished, run-less row — status 'completed' AND run_id NULL.
 * That is the watcher's own rows AND the dashboard ingestion-worker's
 * (lib/ingestion-worker.ts, also 'completed' with no run). Taking those over is
 * intended: both writers insert ON CONFLICT DO NOTHING, so before this fix the
 * stored total depended on which one won the race, and only this total equals
 * the headline the session page shows.
 * Never touched: orchestrator rows (run_id set — RunRunner wins) and rows in any
 * other state (e.g. a toolkit-created 'active' row).
 * `totalCost` undefined = unknown, leave as is; null = unpriced model.
 */
async function upsertSessionRow(
  db: EngineDb,
  sessionId: string,
  projectId: string,
  times: SessionTimes,
  totalCost?: number | null,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const set: Record<string, unknown> = {};
  if (times.startedAt) set.startedAt = sql`LEAST(${sessionsTable.startedAt}, ${times.startedAt})`;
  if (times.endedAt) set.endedAt = sql`GREATEST(COALESCE(${sessionsTable.endedAt}, ${times.endedAt}), ${times.endedAt})`;
  if (totalCost !== undefined) set.totalCost = totalCost;
  try {
    const insert = db
      .insert(sessionsTable)
      .values({
        id: sessionId,
        projectId,
        tool: "claude-code",
        status: "completed",
        pid: null,
        startedAt: times.startedAt ?? nowIso,
        endedAt: times.endedAt ?? nowIso,
        totalCost: totalCost === undefined ? 0 : totalCost,
        runId: null,
      });
    if (Object.keys(set).length === 0) {
      await insert.onConflictDoNothing({ target: sessionsTable.id });
    } else {
      await insert.onConflictDoUpdate({
        target: sessionsTable.id,
        set,
        where: sql`${sessionsTable.runId} IS NULL AND ${sessionsTable.status} = 'completed'`,
      });
    }
  } catch {
    // Non-fatal: span emission still proceeds without sessions_v1 row.
  }
}

/** Rate-card total of the session's stored turns (the headline number); undefined when there are no facts yet or the read fails. */
async function sessionListPrice(db: EngineDb, sessionId: string): Promise<number | null | undefined> {
  try {
    const turns = await loadTurnFacts(db, sessionId);
    return turns.length === 0 ? undefined : listPriceUsd(turns);
  } catch {
    return undefined;
  }
}

/**
 * One-shot repair at startup for rows written before #296: total_cost was frozen
 * at 0 and ended_at at the first scan. Re-derives total_cost and widens
 * started_at/ended_at (never narrows them) from turn_facts, for the same rows
 * upsertSessionRow refreshes. Newest sessions first. Idempotent. The watcher's
 * first tick waits for it, so it can never overwrite a newer tick's total.
 */
async function backfillSessionTotalsFromFacts(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    const res = await db.execute<{ id: string; first_ts: string; last_ts: string }>(sql`
      SELECT s.id,
             to_char(MIN(tf.ts_first) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_ts,
             to_char(MAX(tf.ts_last)  AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_ts
      FROM sessions_v1 s
      JOIN turn_facts tf ON tf.session_id = s.id
      WHERE s.run_id IS NULL AND s.status = 'completed'
      GROUP BY s.id
      ORDER BY MAX(tf.ts_last) DESC, s.id
      LIMIT 5000
    `);
    let updated = 0;
    for (const row of Array.from(res)) {
      const usd = await sessionListPrice(db, row.id);
      if (usd === undefined) continue;
      await db
        .update(sessionsTable)
        .set({
          totalCost: usd,
          startedAt: sql`LEAST(${sessionsTable.startedAt}, ${row.first_ts})`,
          endedAt: sql`GREATEST(COALESCE(${sessionsTable.endedAt}, ${row.last_ts}), ${row.last_ts})`,
        })
        .where(sql`${sessionsTable.id} = ${row.id} AND ${sessionsTable.runId} IS NULL AND ${sessionsTable.status} = 'completed'`);
      updated += 1;
    }
    if (updated > 0) log(`[watcher] backfill: refreshed total_cost/ended_at on ${updated} sessions from turn_facts`);
  } catch (err) {
    log(`[watcher] backfill session totals failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function deriveSessionTimes(entries: JsonlEntry[]): SessionTimes {
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  for (const e of entries) {
    if (!e.timestamp) continue;
    if (!startedAt || e.timestamp < startedAt) startedAt = e.timestamp;
    if (!endedAt || e.timestamp > endedAt) endedAt = e.timestamp;
  }
  return { startedAt, endedAt };
}

// ─── Auto-experiment: toolkit-mode detection + tag stamping ──────────────────
// The hook's `export OTEL_RESOURCE_ATTRIBUTES=…,arth.experiment=auto-toolkit-…`
// trick can never reach the parent claude process (env propagates parent→child,
// not child→parent). So server-side detection is the only reliable signal.
//
// Heuristic — a session is "toolkit" if ANY of these are true:
//   1. Trace has service.name='claude-agents' (canonical toolkit marker —
//      same signal isToolkitOwned() uses; set by toolkit hook on every OTLP
//      payload it ships).
//   2. Any span has skill_name LIKE 'toolkit:%' (kept for forward-compat with
//      future hook versions that set arth.toolkit=true; see otlp-normalize.ts).
//   3. Any span has an event_type only the toolkit hook emits — `PreToolUse`,
//      `PostToolUse`, `SubagentStart`, `InstructionsLoaded`. CC's native JSONL
//      pipeline never produces these, so their presence is unforgeable
//      evidence the toolkit ran (catches the case where the hook reaches the
//      engine via OTLP but neither service.name nor arth.toolkit got through).
//
// Otherwise → baseline. We re-check every tick; first-write-wins on tag.

async function detectToolkitMode(db: EngineDb, sessionId: string): Promise<AutoExperimentMode> {
  const rows = await db.execute<{ has_toolkit: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM traces t
      WHERE t.session_id = ${sessionId}
        AND t.attributes->>'service.name' = 'claude-agents'
      LIMIT 1
    ) OR EXISTS (
      SELECT 1 FROM spans s
      JOIN traces t ON s.trace_id = t.trace_id
      WHERE t.session_id = ${sessionId}
        AND (
          s.skill_name LIKE 'toolkit:%'
          OR s.event_type IN ('PreToolUse', 'PostToolUse', 'SubagentStart', 'InstructionsLoaded')
        )
      LIMIT 1
    ) AS has_toolkit
  `);
  const r = Array.from(rows)[0];
  return r?.has_toolkit ? "toolkit" : "baseline";
}

async function stampExperimentTagOnMetrics(
  db: EngineDb,
  sessionId: string,
  tag: string,
): Promise<number> {
  // Stamp ONLY where no experiment tag exists yet — never overwrite a manual
  // OTEL_RESOURCE_ATTRIBUTES=arth.experiment=… that the user set explicitly.
  const result = await db.execute<{ id: string }>(sql`
    UPDATE metrics
    SET attributes = jsonb_set(
      COALESCE(attributes, '{}'::jsonb),
      '{arth.experiment}',
      to_jsonb(${tag}::text)
    )
    WHERE session_id_attr = ${sessionId}
      AND NOT (COALESCE(attributes, '{}'::jsonb) ? 'arth.experiment')
    RETURNING id
  `);
  return Array.from(result).length;
}

async function stampExperimentTagOnTraces(
  db: EngineDb,
  sessionId: string,
  tag: string,
): Promise<number> {
  // Stamp toolkit-hook-emitted traces that landed via OTLP without an
  // arth.experiment attribute. Required because for toolkit-owned sessions
  // the JSONL-mapper persistence path is skipped (see tickFile's
  // isToolkitOwned branch) — those traces never go through the mapper's
  // resourceAttrs injection, so they'd otherwise stay untagged forever.
  // Idempotent: only fills empty slots, never overwrites a manual tag.
  const result = await db.execute<{ trace_id: string }>(sql`
    UPDATE traces
    SET attributes = jsonb_set(
      COALESCE(attributes, '{}'::jsonb),
      '{arth.experiment}',
      to_jsonb(${tag}::text)
    )
    WHERE session_id = ${sessionId}
      AND NOT (COALESCE(attributes, '{}'::jsonb) ? 'arth.experiment')
    RETURNING trace_id
  `);
  return Array.from(result).length;
}

// ─── Shared: detect mode + build tag + stamp traces + metrics ────────────────
// Used by tickFile both BEFORE the skip-status early return (to handle
// already-marked toolkit-owned offsets that won't reach JSONL processing
// again) AND after JSONL processing for first-tick freshness.
//
// Idempotent — stamp UPDATEs use WHERE NOT (attributes ? 'arth.experiment')
// so it's safe to call multiple times per tick. Returns the tag that was
// stamped (or null if nothing was needed).
async function stampSessionIfNeeded(
  db: EngineDb,
  sessionId: string,
  log: (msg: string) => void,
  precomputedTag?: string,
): Promise<string | null> {
  if (process.env.ARTH_AUTO_EXPERIMENT_DISABLED === "1") return null;

  // Skip if either traces OR metrics already carry a tag for this session.
  // (Cheap pre-check avoids the detect+build round-trip on hot path.)
  const tagRows = await db.execute<{ trace_tag: string | null; metric_tag: string | null }>(sql`
    SELECT
      (SELECT attributes->>'arth.experiment' FROM traces
        WHERE session_id = ${sessionId} AND attributes ? 'arth.experiment' LIMIT 1) AS trace_tag,
      (SELECT attributes->>'arth.experiment' FROM metrics
        WHERE session_id_attr = ${sessionId} AND attributes ? 'arth.experiment' LIMIT 1) AS metric_tag
  `);
  const r = Array.from(tagRows)[0];
  const existingTag = r?.trace_tag ?? r?.metric_tag ?? null;
  // If BOTH sides already have a tag, nothing to do.
  if (r?.trace_tag && r?.metric_tag) return existingTag;

  // Build a tag. If caller already computed one (mapper path), use it.
  // Otherwise we need JSONL-derived context (branch, prompt) — but for
  // toolkit-owned re-ticks we don't have that. Fall back to minimal context
  // (cwd unknown, branch unknown) — the tag still uniquely identifies the
  // session and classifies as toolkit/baseline correctly.
  let tag = precomputedTag ?? existingTag ?? null;
  if (!tag) {
    const mode = await detectToolkitMode(db, sessionId);
    // Minimal context — branch=nobranch, slug=sessionId-prefix, unix=now.
    // For first-tick (mapper path) the proper ctx is passed via precomputedTag.
    const fallbackCtx = {
      projectCwd: null,
      projectName: null,
      gitBranch: null,
      firstPromptText: `sid-${sessionId.slice(0, 8)}`,
      firstTimestamp: new Date().toISOString(),
    };
    tag = buildAutoExperimentTag(fallbackCtx, mode);
  }
  if (!tag) return null;

  try {
    const [tracesStamped, metricsStamped] = await Promise.all([
      stampExperimentTagOnTraces(db, sessionId, tag),
      stampExperimentTagOnMetrics(db, sessionId, tag),
    ]);
    if (tracesStamped > 0 || metricsStamped > 0) {
      log(
        `[watcher] sid=${sessionId.slice(0, 8)} stamped ${tracesStamped} trace + ${metricsStamped} metric row(s) with ${tag}`,
      );
    }
  } catch (err) {
    log(
      `[watcher] sid=${sessionId.slice(0, 8)} stamp failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return tag;
}

// ─── Cost-only fact reconciliation (toolkit-owned sessions) ─────────────────
//
// PROBLEM: toolkit-owned sessions produce TWO traces for the same session_id:
//   1. A native 'claude-agents' trace carrying traces.cost_usd = native_exact total
//   2. A 'claude-code-jsonl-synth' trace carrying per-turn cost-only spans
//
// classify-owner.ts writes turn_cost_facts rows against the SYNTH trace with
// cost_source='split_static' (JSONL-computed per-turn cost). proRateNativeTotal
// in classify-owner only fires when the span's owning trace has
// cost_source='native_exact' — the synth trace never qualifies because native
// cost lands on the hook trace (correlate-cost.ts prefers non-synth traces).
// Result: sum(tcf) == JSONL-computed total, not the native total. Divergence of
// up to 4× was observed (session e58a03eb, 35 subagent JSONLs, $164.29 JSONL vs
// $41.12 native). This is the r2 invariant violation:
//   session cost == sum(turn_cost_facts) == displayed  ← must hold
//
// FIX: after synthesizing cost-only spans for a toolkit session, look up the
// native total on the non-synth trace and pro-rate the synth trace's split_static
// TCF rows proportionally. The synth trace's traces.cost_usd stays NULL (only
// the native trace carries the authoritative total shown in the header).
//
// Idempotent: rows already at cost_source='native_exact' are skipped in the WHERE
// clause, so re-running does not re-scale already-reconciled rows.

/**
 * Pro-rate the JSONL-synthesized turn_cost_facts on the synth trace to match the
 * authoritative native total on the toolkit-hook trace.
 *
 * Invariant after this call:
 *   SUM(turn_cost_facts.cost_usd WHERE session_id=X)
 *   ≈ SUM(traces.cost_usd WHERE session_id=X AND cost_source='native_exact')
 *
 * @returns Number of turn_cost_facts rows updated (0 means nothing to reconcile).
 */
export async function reconcileToolkitSynthFacts(
  db: EngineDb,
  sessionId: string,
  log: (msg: string) => void,
): Promise<number> {
  // The whole read-scale-write sequence runs inside one transaction holding a
  // per-session advisory lock. Without it, two concurrent reconciles (e.g. the
  // startup backfill racing a tick, or two watcher instances) can both read the
  // same current_total and then double-apply the scale factor — sum(tcf) ends up
  // at native²/total instead of native (observed as issue #229 CI flake).
  // pg_advisory_xact_lock is released automatically at commit/rollback.
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${"tcf-reconcile:" + sessionId}, 0))
    `);

    // Step 1: native total from the hook trace (cost_source='native_exact').
    const nativeResult = await tx.execute<{ native_total: number | null }>(sql`
      SELECT SUM(cost_usd)::double precision AS native_total
      FROM traces
      WHERE session_id = ${sessionId}
        AND cost_source = 'native_exact'
        AND cost_usd > 0
    `);
    const nativeRows = (nativeResult as unknown as { rows?: Array<{ native_total: number | null }> }).rows
      ?? (nativeResult as unknown as Array<{ native_total: number | null }>);
    const nativeTotal: number | null = nativeRows[0]?.native_total ?? null;
    if (!nativeTotal || nativeTotal <= 0) return 0; // no authoritative cost yet

    // Step 2: synth trace id for this session.
    const synthResult = await tx.execute<{ trace_id: string }>(sql`
      SELECT trace_id
      FROM traces
      WHERE session_id = ${sessionId}
        AND attributes->>'service.name' = 'claude-code-jsonl-synth'
      LIMIT 1
    `);
    const synthRows = (synthResult as unknown as { rows?: Array<{ trace_id: string }> }).rows
      ?? (synthResult as unknown as Array<{ trace_id: string }>);
    const synthTraceId: string | null = synthRows[0]?.trace_id ?? null;
    if (!synthTraceId) return 0; // no synth trace — no JSONL was processed

    // Step 3: current total across ALL TCF rows for this synth trace (both
    // split_static and native_exact). We scale ALL rows together rather than only
    // split_static ones because a toolkit session's JSONL is often split across
    // many files (parent + N subagent JSONLs), each processed in a separate tick.
    // Scaling only 'split_static' after tick 1 marks them 'native_exact' summing to
    // native_total; tick 2 then adds more rows and scales THOSE independently,
    // making the session-level sum 2× native_total. Scaling all rows together at
    // every reconcile avoids this drift: if the total already equals native_total
    // (early-exit check below), we're a no-op; if new split_static rows arrived,
    // we redistribute the entire cost budget proportionally to ALL turns' raw costs.
    const currentTotalResult = await tx.execute<{ current_total: number | null; has_split: boolean }>(sql`
      SELECT
        SUM(cost_usd)::double precision AS current_total,
        BOOL_OR(cost_source = 'split_static') AS has_split
      FROM turn_cost_facts
      WHERE trace_id = ${synthTraceId}
        AND cost_usd IS NOT NULL
        AND cost_usd > 0
    `);
    const ctRows = (currentTotalResult as unknown as { rows?: Array<{ current_total: number | null; has_split: boolean }> }).rows
      ?? (currentTotalResult as unknown as Array<{ current_total: number | null; has_split: boolean }>);
    const currentTotal: number | null = ctRows[0]?.current_total ?? null;
    const hasSplit: boolean = ctRows[0]?.has_split ?? false;

    if (!currentTotal || currentTotal <= 0) return 0; // nothing to reconcile yet
    if (!hasSplit && Math.abs(currentTotal - nativeTotal) < 1e-9) return 0; // already consistent

    // Step 4: re-scale ALL positive-cost TCF rows proportionally to their current
    // cost_usd share, so sum(tcf) = native_total. Cost_source set to 'native_exact'
    // on all rows to mark the reconciliation. Rows that were already 'native_exact'
    // from a prior call get re-weighted if new rows arrived since the last call.
    const updateResult = await tx.execute<{ span_id: string }>(sql`
      UPDATE turn_cost_facts
      SET
        cost_usd    = (cost_usd / ${currentTotal}) * ${nativeTotal},
        cost_source = 'native_exact'
      WHERE trace_id = ${synthTraceId}
        AND cost_usd IS NOT NULL
        AND cost_usd > 0
      RETURNING span_id
    `);
    const updatedRows = (updateResult as unknown as { rows?: Array<{ span_id: string }> }).rows
      ?? (updateResult as unknown as Array<{ span_id: string }>);
    const updated = updatedRows.length;

    if (updated > 0) {
      log(
        `[watcher] sid=${sessionId.slice(0, 8)} reconciled ${updated} tcf rows: ` +
        `combined=$${currentTotal.toFixed(5)} → native=$${nativeTotal.toFixed(5)}`,
      );
    }
    return updated;
  });
}

// ─── Cost-only span filter (toolkit-owned sessions) ─────────────────────────

/**
 * Keep ONLY cost-bearing assistant_turn spans from a synthesized OTLP body.
 *
 * The toolkit hook owns the lifecycle/DAG of a session (user.prompt, tool.use,
 * session.response) but NEVER emits per-turn cost spans — and native OTEL only
 * writes a trace-LEVEL cost total, no per-turn breakdown. So for a hook-covered
 * session, nothing supplies the cost-bearing assistant_turn spans that CAP's
 * classifier needs to build turn_cost_facts. We synthesize ONLY those cost
 * spans from the JSONL and drop the tool_use/lifecycle spans (the hook already
 * owns them) so we never compete on the DAG while still filling in per-turn cost.
 */
export function keepOnlyCostSpans(
  body: ReturnType<typeof mapJsonlToOtlp>["body"],
): { body: ReturnType<typeof mapJsonlToOtlp>["body"]; spanCount: number } {
  let kept = 0;
  const resourceSpans = (body.resourceSpans ?? []).map((rs) => ({
    ...rs,
    scopeSpans: (rs.scopeSpans ?? []).map((ss) => {
      const spans = (ss.spans ?? []).filter((sp) => {
        // Cost-bearing iff event_type=assistant_turn OR it carries cost.usd.
        // (Stays aligned with the classifier's cost-bearing predicate so a future
        // cost span type isn't silently dropped for toolkit-owned sessions.)
        const attrs = sp.attributes ?? [];
        const ev = attrs.find((a) => a.key === "event_type")?.value?.stringValue;
        const hasCost = attrs.some((a) => a.key === "cost.usd");
        return ev === "assistant_turn" || hasCost;
      });
      kept += spans.length;
      return { ...ss, spans };
    }),
  }));
  return { body: { ...body, resourceSpans }, spanCount: kept };
}

// ─── Per-file tick ────────────────────────────────────────────────────────────

async function tickFile(
  deps: SessionWatcherDeps,
  filePath: string,
  log: (msg: string) => void,
): Promise<FileTickResult> {
  const { db, persistFn } = deps;

  // Load (or create) offset row
  const existing = await db
    .select()
    .from(sessionWatcherOffsets)
    .where(eq(sessionWatcherOffsets.filePath, filePath))
    .limit(1);
  let offset = 0n;
  let status = "pending";
  let knownSessionId: string | null = null;
  if (existing.length > 0) {
    offset = existing[0].byteOffset;
    status = existing[0].status;
    knownSessionId = existing[0].sessionId;
  }
  // Cost-only mode: a hook-covered session for which we synthesize ONLY the
  // per-turn cost spans (see keepOnlyCostSpans). Sticky across ticks via the
  // 'emitting_cost_only' status. Set on first sight for toolkit-owned sessions.
  let costOnly = status === "emitting_cost_only";

  // Stamp runs on EVERY tick — including ticks of already-skipped files.
  // Toolkit-owned sessions get their offset marked skipped_toolkit_owns on
  // first sight. On the very next tick, this status check would short-circuit
  // before the stamp logic further down ever ran, leaving the session
  // permanently untagged in /experiments. We stamp first using knownSessionId
  // (resolved from the offset row — guaranteed non-null for previously-seen
  // files), then enforce the skip. Idempotent UPDATE means double-stamping
  // costs nothing.
  if (knownSessionId) {
    await stampSessionIfNeeded(db, knownSessionId, log);
  }

  if (status === "skipped_toolkit_owns") {
    return { spansEmitted: 0, skipped: true };
  }

  // Read new bytes BEFORE the dedup check. We need to read the JSONL content
  // to get the canonical sessionId (the JSON body's `sessionId` field — NOT
  // the filename, which is the wrong id for subagent JSONLs at
  // <project>/<parent>/subagents/agent-*.jsonl).
  const { newOffset, entries } = await readEntriesFromOffset(filePath, offset);
  if (entries.length === 0) {
    if (existing.length > 0) {
      await db
        .update(sessionWatcherOffsets)
        .set({ lastSeenAt: new Date() })
        .where(eq(sessionWatcherOffsets.filePath, filePath));
    }
    // For emitting_cost_only sessions: reconcile on every idle tick so that
    // classifySpanCosts rows written async by the previous tick's persistFn
    // call are corrected to the native total. classifySpanCosts is fire-and-
    // forget inside persistNormalized — await the in-flight runs first so the
    // reconcile never scales a partial set of rows (issue #229 flake: on slow
    // machines "by the next tick" was NOT enough).
    if (costOnly && knownSessionId) {
      await flushPendingCostClassifications();
      await reconcileToolkitSynthFacts(db, knownSessionId, log);
    }
    return { spansEmitted: 0, skipped: false };
  }

  const sessionIdFromJson = entries.find((e) => e.sessionId)?.sessionId ?? null;
  // Trust JSON content; fall back to remembered/filename id if JSON is absent.
  const sessionId =
    sessionIdFromJson ?? knownSessionId ?? sessionIdFromFilename(filePath);

  // Run Explorer turn_facts (plan B4): persist measured per-turn facts for EVERY
  // session, including toolkit-owned ones (costOnly) — this sits before and
  // outside the costOnly span-synthesis branch below. Idempotent upsert on
  // (session_id, message_id); non-fatal so span emission is never blocked.
  try {
    await ingestRecords(db, sessionId, entries);
  } catch (err) {
    log(`[watcher] turn_facts ingest failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Auto-experiment tag — uses JSONL context (branch, prompt) for a richer
  // tag than the fallback in stampSessionIfNeeded. Runs BEFORE the toolkit-
  // owned skip check so first-tick toolkit sessions get a properly-named tag.
  // Idempotent — re-runs across ticks are safe.
  const autoDisabled = process.env.ARTH_AUTO_EXPERIMENT_DISABLED === "1";
  const resourceAttrs = await pullResourceAttrs(db, sessionId);
  let computedTag: string | null = null;
  if (!resourceAttrs["arth.experiment"] && !autoDisabled) {
    const mode = await detectToolkitMode(db, sessionId);
    const ctx = deriveContext(entries);
    computedTag = buildAutoExperimentTag(ctx, mode);
    if (computedTag) resourceAttrs["arth.experiment"] = computedTag;
  }
  const tagFromContext = resourceAttrs["arth.experiment"];
  if (tagFromContext) {
    await stampSessionIfNeeded(db, sessionId, log, tagFromContext);
  }

  // First time we see this file: check toolkit ownership using the REAL
  // sessionId. Skips main JSONLs whose toolkit hook fully emitted spans;
  // subagent JSONLs share the parent sessionId so they ride the same decision.
  if (existing.length === 0) {
    const owned = await isToolkitOwned(db, sessionId);
    if (owned) {
      // Toolkit hook owns this session's lifecycle/DAG but emits NO per-turn
      // cost spans (and native OTEL only gives a trace-level total). Synthesize
      // ONLY the cost-bearing assistant_turn spans so CAP per-turn facts exist
      // and correlate to the hook's owner spans. Lifecycle spans are dropped to
      // avoid competing with the hook. Sticky via 'emitting_cost_only' status.
      costOnly = true;
      log(`[watcher] session ${sessionId} toolkit-owned → cost-only synthesis ${filePath}`);
    }
  }

  // Hub-display fix: upsert projects + sessions_v1 rows from JSONL context.
  // The Hub joins projects.id ↔ sessions_v1.project_id (both basename-keyed).
  // Without this, no-toolkit sessions land in `traces` but show as `#<id>`
  // because no Hub-visible rows exist. Both upserts use ON CONFLICT DO NOTHING
  // so toolkit's RunRunner.onSessionId path always wins any race.
  const ctxCwd = entries.find((e) => (e as { cwd?: string }).cwd)?.cwd as string | undefined;
  if (ctxCwd) {
    const projectId = await upsertProjectFromCwd(db, ctxCwd);
    if (projectId) {
      const times = deriveSessionTimes(entries);
      // turn_facts were ingested above, so this is the session's total so far.
      await upsertSessionRow(db, sessionId, projectId, times, await sessionListPrice(db, sessionId));
    }
  }

  const mappedFull = mapJsonlToOtlp({ entries, resourceAttrs, sessionId });
  // Toolkit-owned sessions: keep only the cost-bearing assistant_turn spans
  // (the hook owns the lifecycle spans). Non-owned sessions: full synthesis.
  const mapped = costOnly ? keepOnlyCostSpans(mappedFull.body) : { body: mappedFull.body, spanCount: mappedFull.spanCount };
  let spansEmitted = 0;
  if (mapped.spanCount > 0 && mapped.body.resourceSpans && mapped.body.resourceSpans.length > 0) {
    const normalized = normalizeOtlpBody(mapped.body);
    await persistFn(db, normalized);
    spansEmitted = mapped.spanCount;
  }

  // r2 invariant: for toolkit-owned sessions the JSONL-synthesized per-turn cost
  // (split_static TCF rows) must equal the authoritative native total on the hook
  // trace. Pro-rate whenever new spans landed OR the native total arrived between
  // ticks. Idempotent — rows already at 'native_exact' are excluded by the WHERE
  // clause. Flush first: the TCF rows are written by the fire-and-forget
  // classifySpanCosts kicked off inside persistFn above — reconciling before
  // they land would scale a partial set (issue #229).
  if (costOnly) {
    await flushPendingCostClassifications();
    await reconcileToolkitSynthFacts(db, sessionId, log);
  }

  // Persist new offset
  const emitStatus = costOnly ? "emitting_cost_only" : "emitting";
  await db
    .insert(sessionWatcherOffsets)
    .values({
      filePath,
      sessionId,
      byteOffset: newOffset,
      lastSeenAt: new Date(),
      status: emitStatus,
    })
    .onConflictDoUpdate({
      target: sessionWatcherOffsets.filePath,
      set: {
        byteOffset: newOffset,
        lastSeenAt: new Date(),
        status: emitStatus,
      },
    });

  if (spansEmitted > 0) {
    log(
      `[watcher] sid=${sessionId.slice(0, 8)} +${spansEmitted} spans (offset ${offset} → ${newOffset})`,
    );
  }
  return { spansEmitted, skipped: false };
}

/**
 * One-shot backfill at startup. Earlier versions of `isToolkitOwned()` checked
 * `metrics.service_name='claude-agents'` instead of actual spans. That caused
 * sessions where the toolkit emitted only a metric heartbeat (but no spans —
 * the documented "spans piled in retry" scenario) to be marked
 * `skipped_toolkit_owns` permanently. After the dedup fix lands, this flips
 * those rows back to `pending` IFF the session genuinely has zero
 * toolkit-emitted spans. The next tick then synthesizes from the JSONL.
 *
 * Idempotent — running multiple times is a no-op once orphans are cleared.
 */
async function backfillOrphanedSkips(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    const result = await db.execute<{ file_path: string }>(sql`
      WITH orphaned AS (
        SELECT swo.file_path
        FROM session_watcher_offsets swo
        WHERE swo.status = 'skipped_toolkit_owns'
          AND NOT EXISTS (
            SELECT 1 FROM traces t
            WHERE t.session_id = swo.session_id
              AND t.attributes->>'service.name' = 'claude-agents'
              AND EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = t.trace_id)
          )
      )
      UPDATE session_watcher_offsets
      SET status = 'pending', byte_offset = 0, last_seen_at = NOW()
      WHERE file_path IN (SELECT file_path FROM orphaned)
      RETURNING file_path
    `);
    const rows = Array.from(result) as Array<{ file_path: string }>;
    if (rows.length > 0) {
      log(`[watcher] backfill: unmarked ${rows.length} orphan skipped_toolkit_owns rows`);
    }
  } catch (err) {
    log(`[watcher] backfill failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Backfill per-turn cost for genuinely toolkit-owned sessions that earlier
 * versions marked 'skipped_toolkit_owns' (skipped entirely). Those carry the
 * hook's owner spans but NO cost-bearing spans → empty CAP rollup. Flip them to
 * 'emitting_cost_only' with offset 0 so the next tick synthesizes ONLY their
 * cost-bearing assistant_turn spans (lifecycle stays hook-owned).
 *
 * No double-count: only these split_static facts enter turn_cost_facts; the
 * native metric remains the trace-level reference total (not a fact row).
 *
 * MUST run AFTER backfillOrphanedSkips so only genuinely hook-covered sessions
 * are still marked skipped_toolkit_owns by the time this runs. Idempotent —
 * once flipped, no rows match status='skipped_toolkit_owns' on re-run.
 */
async function backfillToolkitOwnedCostOnly(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    const result = await db.execute<{ file_path: string }>(sql`
      UPDATE session_watcher_offsets
      SET status = 'emitting_cost_only', byte_offset = 0, last_seen_at = NOW()
      WHERE status = 'skipped_toolkit_owns'
      RETURNING file_path
    `);
    const rows = Array.from(result) as Array<{ file_path: string }>;
    if (rows.length > 0) {
      log(`[watcher] backfill: ${rows.length} toolkit-owned session(s) → cost-only re-synthesis`);
    }
  } catch (err) {
    log(`[watcher] cost-only backfill failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One-shot cleanup at startup. Pre-PR #110, subagent JSONL files (named
 * `agent-*.jsonl`) were treated as standalone sessions whose `session_id`
 * equalled the filename. Result: 2681+ orphan rows in the Hub keyed on
 * `agent-XXX`. PR #110's mapper fix prevents NEW rows from being created
 * this way (it reads `sessionId` from the JSON body which always points to
 * the parent session), but the stale rows remain.
 *
 * Cascade: `spans.trace_id → traces.trace_id ON DELETE CASCADE` so deleting
 * the trace row also drops its spans. Toolkit-emitted rows (service.name=
 * 'claude-agents') never use `agent-` session ids, so this delete only
 * targets watcher-path pre-fix stale data.
 *
 * Idempotent — running multiple times after the data is gone is a no-op.
 */
async function backfillStaleAgentTraces(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    const result = await db.execute<{ trace_id: string }>(sql`
      DELETE FROM traces
      WHERE session_id LIKE 'agent-%'
      RETURNING trace_id
    `);
    const rows = Array.from(result) as Array<{ trace_id: string }>;
    if (rows.length > 0) {
      log(`[watcher] backfill: deleted ${rows.length} stale agent-XXX trace rows (pre-PR #110)`);
    }
    // Sister cleanup: session_segments isn't FK-cascaded from traces, so the
    // agent-XXX session_segments rows survive the trace delete and continue
    // showing up in the Hub as numeric `agent-XXX` ghosts. Delete them too.
    const segs = await db.execute<{ session_id: string }>(sql`
      DELETE FROM session_segments WHERE session_id LIKE 'agent-%' RETURNING session_id
    `);
    const segRows = Array.from(segs) as Array<{ session_id: string }>;
    if (segRows.length > 0) {
      log(`[watcher] backfill: deleted ${segRows.length} stale agent-XXX session_segments rows`);
    }
  } catch (err) {
    log(`[watcher] backfill agent traces failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One-shot cleanup at startup (claude-agents#513). Delete EMPTY hook sessions:
 * a launched-and-abandoned Claude Code session used to export a `session.start`
 * root span (plus lifecycle spans — instructions.loaded, notification,
 * session.end) before any user activity, and the segmenter dutifully opened a
 * session_segments row for it. Those rows render in /traces and the Hub as
 * "0 prompts, — cost" ghosts and dilute every per-session aggregate.
 *
 * The hook fix (claude-agents PR for #513) stops NEW empties at the source —
 * the root span is now emitted lazily on the first substantive event. This
 * clears the accumulated backlog on the next container start. There is no
 * retention job, so without this the rows persist forever.
 *
 * Definition of "empty" (all must hold, per session_id):
 *   - every span across all of the session's traces is a lifecycle span
 *     (session.start / session.end / instructions.loaded / notification /
 *     cwd.changed / worktree.* / teammate.idle) — no user.prompt, agent.*,
 *     task.*, tool.*, permission.*, compact.*, stop, phase, skill spans;
 *   - the session has NO cost — Claude Code's native OTEL emits session-count
 *     pings even for a launch-and-exit, so "no metrics rows" would match
 *     nothing; the Hub's own ghost-stub rule keys on `claude_code.cost.usage`,
 *     and cost-only / observer sessions (cost > 0) are never touched;
 *   - the session is not a cloud run (no sessions_v1.run_id);
 *   - it is quiet — last span older than 10 minutes — so a session that is
 *     mid-launch right now is never swept.
 * Deletes traces (spans cascade) + session_segments for those session_ids.
 * Never touches sessions_v1, projects, or metrics. Idempotent.
 */
async function backfillEmptySessions(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    const rows = Array.from(await db.execute<{ session_id: string }>(sql`
      WITH candidate AS (
        SELECT t.session_id
        FROM traces t
        WHERE t.session_id IS NOT NULL
          AND t.session_id !~ '^agent-'
        GROUP BY t.session_id
        HAVING MAX(COALESCE(t.last_span_at, t.started_at)) < NOW() - INTERVAL '10 minutes'
           AND COALESCE(SUM(t.cost_usd), 0) = 0
           AND COALESCE(SUM(t.prompts_total), 0) = 0
      ),
      empty AS (
        SELECT c.session_id
        FROM candidate c
        WHERE NOT EXISTS (
          SELECT 1 FROM spans sp
          JOIN traces tt ON tt.trace_id = sp.trace_id
          WHERE tt.session_id = c.session_id
            AND sp.name NOT IN ('session.start', 'session.end', 'instructions.loaded',
                                'notification', 'cwd.changed', 'teammate.idle')
            AND sp.name NOT LIKE 'worktree.%'
        )
        AND COALESCE((SELECT SUM(m.value_double) FROM metrics m
                      WHERE m.session_id_attr = c.session_id
                        AND m.metric_name = 'claude_code.cost.usage'), 0) = 0
        AND NOT EXISTS (SELECT 1 FROM sessions_v1 sv WHERE sv.id = c.session_id AND sv.run_id IS NOT NULL)
      ),
      del_segs AS (
        DELETE FROM session_segments s
        WHERE s.session_id IN (SELECT session_id FROM empty)
        RETURNING s.session_id
      ),
      del_traces AS (
        DELETE FROM traces t
        WHERE t.session_id IN (SELECT session_id FROM empty)
        RETURNING t.session_id
      )
      SELECT DISTINCT session_id FROM del_traces
    `));
    if (rows.length > 0) {
      log(`[watcher] backfill: deleted ${rows.length} empty session(s) — root/lifecycle spans only, no prompts, no metrics (claude-agents#513)`);
    }
  } catch (err) {
    log(`[watcher] backfill empty sessions failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One-shot cleanup at startup. Backfill empty `session_segments.project_id`
 * and empty `traces.project_id` from `sessions_v1.project_id → projects.path`.
 *
 * Why this exists: pre-PR #111 the OTLP normalizer wrote empty string to
 * `traces.project_id` when the resource attrs didn't carry `project.cwd`.
 * The segmenter then propagated empty to `session_segments.project_id`.
 * Result: Hub renders these sessions as `#<short-id>` numeric fallback
 * because the multi-key project-name resolution finds nothing.
 *
 * This backfill cures it for any session that DOES have a `sessions_v1`
 * row (set up by RunRunner.onSessionId, watcher's own `upsertSessionRow`,
 * or `backfillToolkitOrphanSessions`). Sessions still without a
 * `sessions_v1` row are out of reach here — they need
 * `backfillWatcherOrphanSessions` to read their JSONL first.
 *
 * Toolkit safety: only writes the cwd path (from projects.path) into
 * rows that were already empty. Never overwrites existing values. Never
 * touches sessions_v1 or projects. Idempotent.
 */
async function backfillEmptyProjectIds(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    const segRes = await db.execute<{ session_id: string }>(sql`
      UPDATE session_segments AS s
      SET project_id = p.path
      FROM sessions_v1 sv, projects p
      WHERE sv.id = s.session_id
        AND p.id = sv.project_id
        AND COALESCE(NULLIF(s.project_id, ''), NULL) IS NULL
      RETURNING s.session_id
    `);
    const segCount = Array.from(segRes).length;
    const traceRes = await db.execute<{ session_id: string }>(sql`
      UPDATE traces AS t
      SET project_id = p.path
      FROM sessions_v1 sv, projects p
      WHERE sv.id = t.session_id
        AND p.id = sv.project_id
        AND COALESCE(NULLIF(t.project_id, ''), NULL) IS NULL
      RETURNING t.session_id
    `);
    const traceCount = Array.from(traceRes).length;
    if (segCount + traceCount > 0) {
      log(`[watcher] backfill: filled empty project_id on ${segCount} segments + ${traceCount} traces`);
    }
  } catch (err) {
    log(`[watcher] backfill empty project_ids failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One-shot cleanup at startup. Heal watcher-path orphan sessions —
 * sessions where the JSONL was processed pre-PR #111 (no resource attrs)
 * so `session_segments.project_id` ended up empty AND no `sessions_v1`
 * row was ever created.
 *
 * Approach: read the JSONL file's first line (which always has `cwd`),
 * derive basename, upsert projects + sessions_v1. Then
 * `backfillEmptyProjectIds` (which runs next at startup) picks up these
 * newly-linked sessions and fills their segment/trace project_ids.
 *
 * Toolkit safety: only targets sessions where `sessions_v1` is missing
 * AND `session_watcher_offsets` already has a row (= watcher processed
 * the JSONL at some point). Toolkit sessions all have `sessions_v1`
 * rows via `RunRunner.onSessionId`, so they're never touched. All
 * upserts use ON CONFLICT DO NOTHING.
 */
async function backfillWatcherOrphanSessions(
  db: EngineDb,
  log: (msg: string) => void,
): Promise<void> {
  try {
    const result = await db.execute<{ session_id: string; file_path: string }>(sql`
      SELECT DISTINCT w.session_id, w.file_path
      FROM session_watcher_offsets w
      LEFT JOIN sessions_v1 sv ON sv.id = w.session_id
      WHERE sv.id IS NULL
        AND w.session_id !~ '^agent-'
        AND w.session_id !~ '^(rootcause-|diag-|real-test-|option-b-)'
      LIMIT 500
    `);
    const rows = Array.from(result) as Array<{ session_id: string; file_path: string }>;
    let healed = 0;
    for (const row of rows) {
      try {
        const buf = await readFile(row.file_path, "utf8");
        // First line with a `cwd` is enough — all entries in a session share cwd.
        let cwd: string | null = null;
        for (const line of buf.split("\n")) {
          if (!line.trim()) continue;
          try {
            const e = JSON.parse(line) as { cwd?: string };
            if (e.cwd) {
              cwd = e.cwd;
              break;
            }
          } catch {
            // skip malformed
          }
        }
        if (!cwd) continue;
        const projectId = await upsertProjectFromCwd(db, cwd);
        if (!projectId) continue;
        await upsertSessionRow(db, row.session_id, projectId, {
          startedAt: null,
          endedAt: null,
        });
        healed += 1;
      } catch {
        // File missing or unreadable — skip this orphan, move on
      }
    }
    if (healed > 0) {
      log(`[watcher] backfill: healed ${healed} watcher-orphan sessions (read JSONL → upserted project + sessions_v1)`);
    }
  } catch (err) {
    log(`[watcher] backfill watcher orphans failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Periodic backfill — for every toolkit-emitted trace (service.name=
 * 'claude-agents') that has no `sessions_v1` row, derive the project
 * basename from `traces.project_id` (full cwd path) and upsert both rows.
 *
 * Why this exists: `RunRunner.onSessionId` is the ONLY code path that
 * inserts `sessions_v1` for toolkit sessions, and it only fires when the
 * user wrapped CC in an orchestrate run (`arth start ...`). Users running
 * plain `claude` with the toolkit installed get traces but no Hub-visible
 * row. This catch-up loop fills the gap without touching the OTLP hot
 * path — runs in the same watcher polling interval, every tick.
 *
 * Safe wrt toolkit: read-only on `traces`, both writes use ON CONFLICT
 * DO NOTHING, so if `RunRunner.onSessionId` later fires for the same id,
 * it wins silently.
 */
async function backfillToolkitOrphanSessions(
  db: EngineDb,
  log: (msg: string) => void,
): Promise<void> {
  try {
    const result = await db.execute<{ session_id: string; project_id: string | null }>(sql`
      SELECT DISTINCT t.session_id, t.project_id
      FROM traces t
      WHERE t.attributes->>'service.name' = 'claude-agents'
        AND t.session_id IS NOT NULL
        AND t.session_id !~ '^(rootcause-|diag-|real-test-|option-b-|claude-agents-test|diag-test)'
        AND NOT EXISTS (SELECT 1 FROM sessions_v1 s WHERE s.id = t.session_id)
      LIMIT 100
    `);
    const rows = Array.from(result) as Array<{ session_id: string; project_id: string | null }>;
    let healed = 0;
    for (const row of rows) {
      if (!row.project_id) continue;
      const projectId = await upsertProjectFromCwd(db, row.project_id);
      if (!projectId) continue;
      // We don't have JSONL entries here, so leave times null → upsertSessionRow
      // falls back to now().
      await upsertSessionRow(db, row.session_id, projectId, { startedAt: null, endedAt: null });
      healed += 1;
    }
    if (healed > 0) {
      log(`[watcher] backfill: healed ${healed} toolkit-orphan sessions (no sessions_v1 row)`);
    }
  } catch (err) {
    log(`[watcher] backfill toolkit orphans failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One-shot cleanup at startup. Sister to `backfillStaleAgentTraces` — fixes
 * the `session_watcher_offsets` rows that key on the wrong session id for
 * subagent JSONLs. Parent UUID is extractable from the path itself:
 *   `<root>/<encoded-project>/<parent-uuid>/subagents/agent-XXX.jsonl`
 * So we set `session_id = <parent-uuid>` for any offset row whose path
 * matches that pattern AND whose session_id still starts with `agent-`.
 *
 * Idempotent — once the rows are corrected, the regex match drops them.
 */
async function backfillSubagentOffsetIds(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    const result = await db.execute<{ file_path: string }>(sql`
      UPDATE session_watcher_offsets
      SET session_id = regexp_replace(file_path, '.*/([0-9a-f-]{36})/subagents/agent-[^/]+\\.jsonl$', '\\1')
      WHERE file_path ~ '/[0-9a-f-]{36}/subagents/agent-[^/]+\\.jsonl$'
        AND session_id LIKE 'agent-%'
      RETURNING file_path
    `);
    const rows = Array.from(result) as Array<{ file_path: string }>;
    if (rows.length > 0) {
      log(`[watcher] backfill: rekeyed ${rows.length} subagent offset rows to parent sessionId`);
    }
  } catch (err) {
    log(`[watcher] backfill subagent offsets failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One-shot backfill at startup. Repairs already-replayed sessions whose JSONL-
 * synthesized turn_cost_facts diverge from the authoritative native total.
 *
 * This covers the window between when a session's JSONL was first processed and
 * when the native cost metric arrived (or before this reconciliation was added).
 * Result: session e58a03eb-type divergence ($164.29 JSONL vs $41.12 native) is
 * corrected in-place so the r2 invariant holds going forward.
 *
 * Runs AFTER backfillToolkitOwnedCostOnly so any newly-flipped cost-only sessions
 * get their first JSONL synthesis on the next tick before we try to reconcile
 * (nothing to reconcile if TCF rows don't exist yet).
 *
 * Capped at 200 sessions per startup — enough to catch the historical backlog
 * without starving the first real-data tick. Sessions beyond the cap are picked up
 * on subsequent startups or via the per-tick reconcile in tickFile.
 *
 * Idempotent — TCF rows at cost_source='native_exact' are skipped in the WHERE
 * clause inside reconcileToolkitSynthFacts.
 */
async function backfillCostOnlyReconciliation(db: EngineDb, log: (msg: string) => void): Promise<void> {
  try {
    // Find sessions that have BOTH a native trace (native_exact) AND a synth trace
    // whose TCF sum differs from the native total — these need reconciliation.
    // Split_static rows indicate the session was never reconciled; native_exact TCF
    // rows whose sum != native_total indicate partial reconciliation (e.g. only the
    // parent JSONL was processed, not all subagent JSONLs yet). Cap to 200.
    const sessionResult = await db.execute<{ session_id: string }>(sql`
      SELECT DISTINCT synth.session_id
      FROM traces synth
      JOIN traces native_t ON native_t.session_id = synth.session_id
        AND native_t.cost_source = 'native_exact'
        AND native_t.cost_usd > 0
      JOIN turn_cost_facts tcf ON tcf.trace_id = synth.trace_id
        AND tcf.cost_usd IS NOT NULL
        AND tcf.cost_usd > 0
      WHERE synth.attributes->>'service.name' = 'claude-code-jsonl-synth'
        AND (
          -- Unreconciled rows exist
          EXISTS (
            SELECT 1 FROM turn_cost_facts t2
            WHERE t2.trace_id = synth.trace_id AND t2.cost_source = 'split_static'
          )
          OR
          -- Already reconciled but sum differs from native (partial reconcile drift)
          ABS((
            SELECT SUM(t2.cost_usd) FROM turn_cost_facts t2
            WHERE t2.trace_id = synth.trace_id AND t2.cost_usd > 0
          ) - native_t.cost_usd) > 1e-9
        )
      LIMIT 200
    `);
    const rows = Array.from(sessionResult) as Array<{ session_id: string }>;
    let reconciled = 0;
    for (const row of rows) {
      try {
        const updated = await reconcileToolkitSynthFacts(db, row.session_id, log);
        if (updated > 0) reconciled++;
      } catch (err) {
        log(`[watcher] backfill reconcile failed for ${row.session_id.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (reconciled > 0) {
      log(`[watcher] backfill: reconciled cost-only facts for ${reconciled}/${rows.length} session(s)`);
    }
  } catch (err) {
    log(`[watcher] backfill cost reconciliation failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── Public entrypoint ────────────────────────────────────────────────────────

export function startSessionWatcher(
  deps: SessionWatcherDeps,
  opts: SessionWatcherOptions,
): SessionWatcher {
  const log = opts.log ?? ((m) => console.log(m));
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const maxFilesPerTick = opts.maxFilesPerTick ?? 1000;
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  // One-shot startup backfills. All target pre-existing stale data and
  // never touch toolkit hot-path writes. Order matters:
  //   1. orphan-skips first (some sessions may be re-readable now), THEN flip
  //      genuinely toolkit-owned skips to cost-only re-synthesis (per-turn cost
  //      for hook-covered/native-OTEL sessions — CAP rollup was empty for them)
  //   2. reconcile cost-only facts (r2 invariant: sum(tcf) == native total)
  //   3. delete agent-XXX so the next two don't waste cycles on them
  //   3b. delete empty launched-and-abandoned hook sessions (claude-agents#513)
  //   4. rekey subagent offset rows
  //   5. heal watcher orphans (creates projects + sessions_v1 from JSONL)
  //   6. fill empty segment/trace project_ids from now-populated sessions_v1
  // Tracked so stop() can await them — otherwise a stopped watcher leaves
  // backfill reconciles/updates racing whatever the caller does next
  // (test teardown deletes, another watcher's ticks — issue #229).
  // Ticks write sessions_v1.total_cost too; the first one waits for this repair
  // so a stale read here can never overwrite a newer tick's total.
  const sessionTotalsReady = backfillTurnFacts(deps.db, opts.rootDir, TURN_FACTS_BACKFILL_DAYS, log)
    .catch(() => {})
    .then(() => backfillSessionTotalsFromFacts(deps.db, log))
    .catch(() => {});
  const startupBackfills = Promise.allSettled([
    backfillOrphanedSkips(deps.db, log)
      .then(() => backfillToolkitOwnedCostOnly(deps.db, log))
      .then(() => backfillCostOnlyReconciliation(deps.db, log))
      .catch(() => {}),
    backfillStaleAgentTraces(deps.db, log).catch(() => {}),
    backfillEmptySessions(deps.db, log).catch(() => {}),
    backfillSubagentOffsetIds(deps.db, log).catch(() => {}),
    sessionTotalsReady,
    backfillWatcherOrphanSessions(deps.db, log)
      .catch(() => {})
      .then(() => backfillEmptyProjectIds(deps.db, log).catch(() => {})),
  ]);

  async function runOnce() {
    await sessionTotalsReady;
    let filesProcessed = 0;
    let filesWithWork = 0; // only files that produced spans count toward the cap
    let spansEmitted = 0;
    let sessionsSkipped = 0;
    for await (const f of walkJsonl(opts.rootDir)) {
      if (stopped) break;
      if (filesWithWork >= maxFilesPerTick) break;
      try {
        const r = await tickFile(deps, f, log);
        filesProcessed += 1;
        spansEmitted += r.spansEmitted;
        if (r.spansEmitted > 0) filesWithWork += 1;
        if (r.skipped) sessionsSkipped += 1;
      } catch (err) {
        log(`[watcher] error on ${f}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { filesProcessed, spansEmitted, sessionsSkipped };
  }

  async function tick() {
    if (stopped) return;
    try {
      const r = await runOnce();
      if (r.filesProcessed > 0 || r.spansEmitted > 0) {
        log(
          `[watcher] tick files=${r.filesProcessed} spans=${r.spansEmitted} skipped=${r.sessionsSkipped}`,
        );
      }
      // Heal toolkit-orphan sessions that exist in traces but not in
      // sessions_v1. Cheap query (capped to 100 rows/tick), runs alongside
      // JSONL polling so newly-arrived plain-`claude` sessions become
      // Hub-visible without waiting for the next container restart.
      await backfillToolkitOrphanSessions(deps.db, log);
    } catch (err) {
      log(`[watcher] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const interval = setInterval(() => {
    if (stopped) return;
    if (inFlight) return; // skip overlapping ticks
    inFlight = tick().finally(() => {
      inFlight = null;
    });
  }, pollMs);

  // Run an initial tick on next event loop iteration so callers can attach
  // listeners before the first scan completes.
  setImmediate(() => {
    if (stopped) return;
    inFlight = tick().finally(() => {
      inFlight = null;
    });
  });

  return {
    async stop() {
      stopped = true;
      clearInterval(interval);
      if (inFlight) {
        await inFlight.catch(() => {});
      }
      // Barrier semantics (issue #229): after stop() resolves, no async work
      // spawned by this watcher is still touching the DB — startup backfills
      // have settled and every fire-and-forget classifySpanCosts kicked off by
      // our persistFn calls has landed its turn_cost_facts rows. Tests (and any
      // caller sequencing ticks manually via runOnce/stop) rely on this.
      await startupBackfills;
      await flushPendingCostClassifications();
    },
    runOnce,
  };
}
