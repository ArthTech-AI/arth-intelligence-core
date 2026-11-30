/**
 * Integration tests — watcher cost-only reconciliation (r2 invariant).
 *
 * r2 invariant: session cost == sum(turn_cost_facts) == displayed
 *
 * REPRO REPRODUCED:
 *   session e58a03eb — 35 subagent JSONLs, parent JSONL; all processed in
 *   emitting_cost_only mode. JSONL-computed TCF sum = $164.29; native trace
 *   cost_usd = $41.12 (4× divergence). Root cause: classifySpanCosts writes
 *   split_static TCF against the synth trace; proRateNativeTotal only fires
 *   when the span's owning trace has cost_source='native_exact', but the synth
 *   trace never gets native cost (correlate-cost prefers the non-synth trace).
 *
 *   9a15695a — toolkit session; no watcher offset rows; native trace has $6.56
 *   but zero TCF rows (reverse case). AssistantMessage toolkit spans carry no
 *   cost.usd / model → classifySpanCosts filters them out.
 *
 * Requires a live PostgreSQL on DATABASE_URL=postgres://arth:arth@localhost:5433/arth_test.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import { startSessionWatcher } from "../../session-watcher/watcher.js";
import { reconcileToolkitSynthFacts } from "../../session-watcher/watcher.js";
import { persistNormalized } from "../../server.js";
import { getTestDbUrl } from "../test-db-url.js";

const TEST_URL = getTestDbUrl();
const RUN_ID = `rcn_${Date.now()}`;

let client: postgres.Sql;
let db: EngineDb;
let tmpRoot: string;

beforeAll(async () => {
  client = postgres(TEST_URL);
  db = drizzle(client, { schema });
  tmpRoot = join(tmpdir(), `arth-watcher-recon-test-${Date.now()}`);
  await mkdir(tmpRoot, { recursive: true });
});

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
  await client.end();
});

afterEach(async () => {
  // Clean up test-scoped rows. turn_cost_facts → spans → traces (FK order).
  await client`DELETE FROM turn_cost_facts WHERE session_id LIKE ${RUN_ID + "%"}`;
  await client`DELETE FROM spans WHERE trace_id IN (SELECT trace_id FROM traces WHERE session_id LIKE ${RUN_ID + "%"})`;
  await client`DELETE FROM traces WHERE session_id LIKE ${RUN_ID + "%"}`;
  await client`DELETE FROM session_watcher_offsets WHERE session_id LIKE ${RUN_ID + "%"} OR file_path LIKE ${"%" + tmpRoot + "%"}`;
  await client`DELETE FROM sessions_v1 WHERE id LIKE ${RUN_ID + "%"}`;
  await client`DELETE FROM projects WHERE id LIKE ${RUN_ID + "%"}`;
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function runWatcherOnce(rootDir: string): Promise<void> {
  const w = startSessionWatcher(
    { db, persistFn: persistNormalized },
    { rootDir, pollMs: 60_000, log: () => {} },
  );
  await w.runOnce();
  await w.stop();
}

/**
 * Write a JSONL file with assistant turns carrying per-turn cost.
 * totalCostUsd is split evenly across numTurns.
 */
async function writeAssistantJsonl(
  dir: string,
  filename: string,
  sessionId: string,
  cwd: string,
  numTurns: number,
  perTurnInputTokens: number,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, filename);
  const lines: string[] = [];
  for (let i = 0; i < numTurns; i++) {
    lines.push(
      JSON.stringify({
        type: "assistant",
        sessionId,
        cwd,
        gitBranch: "main",
        timestamp: new Date(Date.now() + i * 60_000).toISOString(),
        uuid: `${sessionId}-turn-${i}`,
        parentUuid: i > 0 ? `${sessionId}-turn-${i - 1}` : null,
        isSidechain: false,
        message: {
          id: `msg_${sessionId}_${i}`,
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: perTurnInputTokens,
            output_tokens: 100,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          content: [{ type: "text", text: `turn ${i}` }],
        },
      }),
    );
  }
  await writeFile(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

/**
 * Pre-seed a native toolkit trace so isToolkitOwned() returns true for the session.
 * Sets cost_source='native_exact' and cost_usd so reconciliation has a target.
 */
async function seedNativeTrace(
  sessionId: string,
  traceId: string,
  cwd: string,
  nativeCostUsd: number,
): Promise<void> {
  const projId = cwd.split("/").pop()!;
  // Ensure project row exists (ON CONFLICT DO NOTHING).
  await client`
    INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
    VALUES (${projId}, ${projId}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
    ON CONFLICT DO NOTHING
  `;
  // Toolkit-emitted trace — service.name='claude-agents' + a span → isToolkitOwned() = true.
  await client`
    INSERT INTO traces (trace_id, session_id, project_id, tool, started_at, ended_at, span_count,
                        duration_ms, cost_usd, cost_source, attributes)
    VALUES (${traceId}, ${sessionId}, ${cwd}, 'claude-code',
            NOW(), NOW(), 1, 1000, ${nativeCostUsd}, 'native_exact',
            ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
  `;
  await client`
    INSERT INTO spans (span_id, trace_id, name, event_type, duration_ms, start_ns, end_ns, attributes)
    VALUES (${"sp_tk_" + traceId}, ${traceId}, 'PreToolUse', 'PreToolUse',
            50, 0, 50000000, '{}'::jsonb)
  `;
}

// ─── Bug 1: JSONL-synthesized TCF diverges from native total ─────────────────

describe("Bug 1 — TCF diverges from native total (4× case)", () => {
  it("parent + subagent JSONLs: sum(tcf) is reconciled to native total after watcher tick", async () => {
    const sessionId = `${RUN_ID}_b1a`;
    const cwd = `/synthetic/${RUN_ID}_b1a_proj`;
    const nativeTraceId = `native_${RUN_ID}_b1a`;
    const nativeCostUsd = 0.01; // authoritative native cost — much less than JSONL-computed

    await seedNativeTrace(sessionId, nativeTraceId, cwd, nativeCostUsd);

    // Parent JSONL — 3 turns (high input_tokens → JSONL-computed cost >> native)
    const projDir = join(tmpRoot, `-synthetic-${RUN_ID}_b1a_proj`);
    await writeAssistantJsonl(projDir, `${sessionId}.jsonl`, sessionId, cwd, 3, 50_000);

    // Subagent JSONL — same sessionId (maps to parent), 2 more turns
    const subDir = join(projDir, sessionId, "subagents");
    await writeAssistantJsonl(subDir, "agent-aabb.jsonl", sessionId, cwd, 2, 40_000);

    // Tick 1 — processes both files in emitting_cost_only mode. The watcher
    // flushes the async classifySpanCosts work before reconciling, and stop()
    // is a full barrier (issue #229) — so after this call all TCF rows exist.
    await runWatcherOnce(tmpRoot);
    // Tick 2 — no new bytes; the idle-path reconcile scales any remaining
    // split_static rows to the native total.
    await runWatcherOnce(tmpRoot);

    // TCF sum must equal the NATIVE total after reconciliation
    const tcfRows = await client`
      SELECT SUM(cost_usd)::double precision AS tcf_sum, COUNT(*)::int AS cnt,
             MIN(cost_source) AS min_src, MAX(cost_source) AS max_src
      FROM turn_cost_facts
      WHERE session_id = ${sessionId}
    `;
    const tcfSum: number = tcfRows[0].tcf_sum ?? 0;
    const tcfCount: number = tcfRows[0].cnt ?? 0;

    // We must have some TCF rows (from the 5 assistant turns across both files).
    expect(tcfCount).toBeGreaterThan(0);

    // TCF sum should be within floating-point tolerance of native cost.
    expect(Math.abs(tcfSum - nativeCostUsd)).toBeLessThan(1e-9);

    // All reconciled rows should be stamped native_exact.
    expect(tcfRows[0].max_src).toBe("native_exact");
    expect(tcfRows[0].min_src).toBe("native_exact");
  });

  it("reconciles even when cost classification is slow (issue #229 regression)", async () => {
    // Regression for the CI flake: classifySpanCosts is fired WITHOUT awaiting
    // inside persistNormalized. On a slow box its turn_cost_facts inserts used
    // to land AFTER the watcher's reconcile tick (or after the test read the
    // sum), so sum(tcf) diverged from the native total nondeterministically.
    // Force that timing with the classify test hook and assert the watcher's
    // flush-before-reconcile + stop() barrier still converge in two ticks.
    const sessionId = `${RUN_ID}_b1d`;
    const cwd = `/synthetic/${RUN_ID}_b1d_proj`;
    const nativeTraceId = `native_${RUN_ID}_b1d`;
    const nativeCostUsd = 0.03;

    await seedNativeTrace(sessionId, nativeTraceId, cwd, nativeCostUsd);

    // Single JSONL with 5 turns (the parent+subagent split is covered above;
    // writeAssistantJsonl derives turn uuids from sessionId+index, so two files
    // for one session would collide on span ids and dedupe to one set).
    const projDir = join(tmpRoot, `-synthetic-${RUN_ID}_b1d_proj`);
    await writeAssistantJsonl(projDir, `${sessionId}.jsonl`, sessionId, cwd, 5, 50_000);

    process.env["ARTH_TEST_CLASSIFY_DELAY_MS"] = "75";
    try {
      await runWatcherOnce(tmpRoot);
      await runWatcherOnce(tmpRoot);
    } finally {
      delete process.env["ARTH_TEST_CLASSIFY_DELAY_MS"];
    }

    const rows = await client`
      SELECT SUM(cost_usd)::double precision AS tcf_sum, COUNT(*)::int AS cnt,
             MIN(cost_source) AS min_src, MAX(cost_source) AS max_src
      FROM turn_cost_facts
      WHERE session_id = ${sessionId}
    `;
    expect(rows[0].cnt).toBe(5); // all 5 turns classified, none dropped mid-race
    expect(Math.abs((rows[0].tcf_sum ?? 0) - nativeCostUsd)).toBeLessThan(1e-9);
    expect(rows[0].min_src).toBe("native_exact");
    expect(rows[0].max_src).toBe("native_exact");
  });


  /** classifySpanCosts is fire-and-forget inside persistNormalized — TCF rows
   * land asynchronously after a tick. Poll (bounded) instead of reading
   * immediately; asserting right after runWatcherOnce is a race (failed on CI). */
  async function waitForTcfRows(sessionId: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rows = await client`
        SELECT count(*)::int AS n FROM turn_cost_facts WHERE session_id = ${sessionId}
      `;
      if ((rows[0].n ?? 0) > 0) return;
      if (Date.now() > deadline) throw new Error(`no turn_cost_facts for ${sessionId} after ${timeoutMs}ms`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it("TCF before native cost arrives: split_static; after native cost: reconciled", async () => {
    // Simulates: JSONL processed first, native metric arrives later.
    const sessionId = `${RUN_ID}_b1b`;
    const cwd = `/synthetic/${RUN_ID}_b1b_proj`;
    const nativeTraceId = `native_${RUN_ID}_b1b`;

    // Pre-seed native trace but WITHOUT cost yet (simulates metric not arrived).
    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${`${RUN_ID}_b1b_proj`}, ${`${RUN_ID}_b1b_proj`}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
      ON CONFLICT DO NOTHING
    `;
    await client`
      INSERT INTO traces (trace_id, session_id, project_id, tool, started_at, ended_at,
                          span_count, duration_ms, attributes)
      VALUES (${nativeTraceId}, ${sessionId}, ${cwd}, 'claude-code',
              NOW(), NOW(), 1, 500,
              ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, duration_ms, start_ns, end_ns, attributes)
      VALUES (${"sp_tk_" + nativeTraceId}, ${nativeTraceId}, 'PreToolUse', 'PreToolUse',
              50, 0, 50000000, '{}'::jsonb)
    `;

    const projDir = join(tmpRoot, `-synthetic-${RUN_ID}_b1b_proj`);
    await writeAssistantJsonl(projDir, `${sessionId}.jsonl`, sessionId, cwd, 2, 10_000);

    // First tick: native cost not yet on trace → TCF stays split_static, sum != 0
    await runWatcherOnce(tmpRoot);
    await waitForTcfRows(sessionId);

    const before = await client`
      SELECT MIN(cost_source) AS src FROM turn_cost_facts WHERE session_id = ${sessionId}
    `;
    expect(before[0].src).toBe("split_static"); // not yet reconciled

    // Native cost arrives (simulate correlate-cost writing to the native trace).
    const nativeCostUsd = 0.005;
    await client`
      UPDATE traces SET cost_usd = ${nativeCostUsd}, cost_source = 'native_exact'
      WHERE trace_id = ${nativeTraceId}
    `;

    // Second tick: watcher sees emitting_cost_only, calls reconcileToolkitSynthFacts.
    await runWatcherOnce(tmpRoot);

    const after = await client`
      SELECT SUM(cost_usd)::double precision AS tcf_sum, MIN(cost_source) AS src
      FROM turn_cost_facts WHERE session_id = ${sessionId}
    `;
    const tcfSum: number = after[0].tcf_sum ?? 0;
    expect(Math.abs(tcfSum - nativeCostUsd)).toBeLessThan(1e-9);
    expect(after[0].src).toBe("native_exact");
  });

  it("reconciliation is idempotent: running twice does not double-scale", async () => {
    const sessionId = `${RUN_ID}_b1c`;
    const cwd = `/synthetic/${RUN_ID}_b1c_proj`;
    const nativeTraceId = `native_${RUN_ID}_b1c`;
    const nativeCostUsd = 0.02;

    await seedNativeTrace(sessionId, nativeTraceId, cwd, nativeCostUsd);

    const projDir = join(tmpRoot, `-synthetic-${RUN_ID}_b1c_proj`);
    await writeAssistantJsonl(projDir, `${sessionId}.jsonl`, sessionId, cwd, 2, 20_000);

    // Tick 1 — processes file; the watcher flushes classify work before its
    // reconcile, and stop() barriers the rest (issue #229).
    await runWatcherOnce(tmpRoot);
    // Tick 2 — no new bytes; idle-path reconcile fires with settled TCF rows.
    await runWatcherOnce(tmpRoot);

    // After tick 2, TCF sum must equal native total.
    const afterFirst = await client`
      SELECT SUM(cost_usd)::double precision AS tcf_sum FROM turn_cost_facts
      WHERE session_id = ${sessionId}
    `;
    const firstSum: number = afterFirst[0].tcf_sum ?? 0;
    expect(Math.abs(firstSum - nativeCostUsd)).toBeLessThan(1e-9);

    // Explicit second reconciliation call — should be a no-op (already 'native_exact').
    const updated = await reconcileToolkitSynthFacts(db, sessionId, () => {});
    expect(updated).toBe(0);

    // TCF sum unchanged.
    const afterSecond = await client`
      SELECT SUM(cost_usd)::double precision AS tcf_sum FROM turn_cost_facts
      WHERE session_id = ${sessionId}
    `;
    const secondSum: number = afterSecond[0].tcf_sum ?? 0;
    expect(Math.abs(secondSum - nativeCostUsd)).toBeLessThan(1e-9);
  });
});

// ─── Bug 2: Native-only session has zero TCF rows (reverse case) ─────────────

describe("Bug 2 — native trace with cost but zero TCF rows (reverse case)", () => {
  it("toolkit session with no JSONL: native total present, TCF empty — explains mechanism", async () => {
    // Reproduces 9a15695a scenario: toolkit session visible via OTLP, no JSONL file
    // on disk. AssistantMessage spans carry no cost.usd / model → classifySpanCosts
    // filters them out → zero TCF rows.
    // This test documents the current behaviour and root cause without fixing it
    // (a full fix requires synthesising aggregate TCF from native total, which is
    // out of scope for this PR's surgical fix).
    const sessionId = `${RUN_ID}_b2`;
    const nativeTraceId = `native_${RUN_ID}_b2`;
    const cwd = `/synthetic/${RUN_ID}_b2_proj`;
    const nativeCostUsd = 0.06;

    await seedNativeTrace(sessionId, nativeTraceId, cwd, nativeCostUsd);

    // Insert a toolkit AssistantMessage span — no cost.usd, no model attribute.
    // This is what the live hook emits.
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, duration_ms, start_ns, end_ns, attributes)
      VALUES (${"sp_am_" + nativeTraceId}, ${nativeTraceId}, 'assistant.message', 'AssistantMessage',
              200, 1000000, 201000000,
              ${JSON.stringify({
                "event.type": "AssistantMessage",
                "session.id": sessionId,
                "assistant.message_teaser": "hello",
              })}::jsonb)
    `;

    // No JSONL file → watcher finds nothing to process
    await runWatcherOnce(tmpRoot);

    // Verify: native trace has cost, but TCF is still empty.
    const nativeRow = await client`SELECT cost_usd, cost_source FROM traces WHERE trace_id = ${nativeTraceId}`;
    expect(Number(nativeRow[0].cost_usd)).toBeCloseTo(nativeCostUsd, 8);
    expect(nativeRow[0].cost_source).toBe("native_exact");

    const tcfRows = await client`SELECT COUNT(*)::int AS cnt FROM turn_cost_facts WHERE session_id = ${sessionId}`;
    // Bug 2 documented: zero TCF because no JSONL synthesis happened.
    // AssistantMessage spans have no cost.usd → classifySpanCosts excludes them.
    expect(tcfRows[0].cnt).toBe(0);
  });
});

// ─── reconcileToolkitSynthFacts unit-level integration ───────────────────────

describe("reconcileToolkitSynthFacts — direct call", () => {
  it("returns 0 when no native trace exists", async () => {
    const updated = await reconcileToolkitSynthFacts(db, `${RUN_ID}_nonat`, () => {});
    expect(updated).toBe(0);
  });

  it("returns 0 when synth trace exists but has no split_static TCF rows", async () => {
    // Session with native trace but no JSONL synthesis yet
    const sessionId = `${RUN_ID}_notcf`;
    const nativeTraceId = `native_${RUN_ID}_notcf`;
    const cwd = `/synthetic/${RUN_ID}_notcf_proj`;
    await seedNativeTrace(sessionId, nativeTraceId, cwd, 0.05);
    const updated = await reconcileToolkitSynthFacts(db, sessionId, () => {});
    expect(updated).toBe(0);
  });

  it("correctly scales multiple TCF rows proportionally to native total", async () => {
    // Manual setup: pre-create a synth trace + two TCF rows at known costs.
    const sessionId = `${RUN_ID}_manual`;
    const nativeTraceId = `native_${RUN_ID}_manual`;
    const synthTraceId = `synth_${RUN_ID}_manual`;
    const cwd = `/synthetic/${RUN_ID}_manual_proj`;
    const projId = `${RUN_ID}_manual_proj`;
    const nativeCostUsd = 1.0; // $1 native
    const jsonlCostA = 2.0;    // $2 split_static (A)
    const jsonlCostB = 6.0;    // $6 split_static (B) → total jsonl = $8
    // After reconciliation: A → $0.25, B → $0.75 (proportional to 2/8, 6/8)

    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${projId}, ${projId}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
      ON CONFLICT DO NOTHING
    `;
    // Native trace (toolkit)
    await client`
      INSERT INTO traces (trace_id, session_id, project_id, tool, started_at, ended_at,
                          span_count, duration_ms, cost_usd, cost_source, attributes)
      VALUES (${nativeTraceId}, ${sessionId}, ${cwd}, 'claude-code',
              NOW(), NOW(), 1, 100, ${nativeCostUsd}, 'native_exact',
              ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, duration_ms, start_ns, end_ns, attributes)
      VALUES (${"sp_tk_" + nativeTraceId}, ${nativeTraceId}, 'PreToolUse', 'PreToolUse',
              10, 0, 10000000, '{}'::jsonb)
    `;
    // Synth trace (watcher-synthesized)
    await client`
      INSERT INTO traces (trace_id, session_id, project_id, tool, started_at, ended_at,
                          span_count, duration_ms, attributes)
      VALUES (${synthTraceId}, ${sessionId}, ${cwd}, 'claude-code',
              NOW(), NOW(), 2, 200,
              ${JSON.stringify({ "service.name": "claude-code-jsonl-synth" })}::jsonb)
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, duration_ms, start_ns, end_ns, attributes)
      VALUES
        (${"sp_a_" + synthTraceId}, ${synthTraceId}, 'assistant.message', 'assistant_turn',
         100, 1000000, 101000000, '{}'::jsonb),
        (${"sp_b_" + synthTraceId}, ${synthTraceId}, 'assistant.message', 'assistant_turn',
         100, 2000000, 102000000, '{}'::jsonb)
    `;
    // Pre-seed split_static TCF rows
    await client`
      INSERT INTO turn_cost_facts (span_id, trace_id, session_id, project_id,
                                   cost_usd, cost_source, classified_at, created_at)
      VALUES
        (${"sp_a_" + synthTraceId}, ${synthTraceId}, ${sessionId}, ${cwd},
         ${jsonlCostA}, 'split_static', NOW(), NOW()),
        (${"sp_b_" + synthTraceId}, ${synthTraceId}, ${sessionId}, ${cwd},
         ${jsonlCostB}, 'split_static', NOW(), NOW())
    `;

    const updated = await reconcileToolkitSynthFacts(db, sessionId, () => {});
    expect(updated).toBe(2);

    const rows = await client`
      SELECT span_id, cost_usd::double precision, cost_source
      FROM turn_cost_facts WHERE session_id = ${sessionId}
      ORDER BY span_id
    `;
    expect(rows.length).toBe(2);

    const rowA = rows.find((r) => r.span_id === `sp_a_${synthTraceId}`)!;
    const rowB = rows.find((r) => r.span_id === `sp_b_${synthTraceId}`)!;

    // A: 2/8 * 1.0 = 0.25
    expect(Number(rowA.cost_usd)).toBeCloseTo(0.25, 8);
    // B: 6/8 * 1.0 = 0.75
    expect(Number(rowB.cost_usd)).toBeCloseTo(0.75, 8);
    // Both stamped native_exact
    expect(rowA.cost_source).toBe("native_exact");
    expect(rowB.cost_source).toBe("native_exact");

    // sum(tcf) == native total
    expect(Number(rowA.cost_usd) + Number(rowB.cost_usd)).toBeCloseTo(nativeCostUsd, 8);
  });
});
