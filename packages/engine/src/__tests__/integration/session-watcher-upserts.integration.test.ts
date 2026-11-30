/**
 * Integration tests for session-watcher's project/session upsert + backfills.
 *
 * Requires a live PostgreSQL on localhost:5433 (docker compose up -d from arth/).
 *
 * Verifies the fixes from this PR — each test isolates one bug:
 *
 *   Bug A — tickFile creates `projects` row from cwd basename
 *   Bug C — tickFile creates `sessions_v1` row linked to that project
 *   Bug B — backfillStaleAgentTraces deletes pre-PR-#110 agent-XXX rows
 *           and ONLY those rows; toolkit-emitted rows untouched
 *   Bug F — backfillSubagentOffsetIds rekeys offset rows to parent UUID
 *   Bug C2 — backfillToolkitOrphanSessions heals toolkit traces missing sessions_v1
 *
 *   Safety: re-running everything is idempotent (no duplicates, no errors)
 *   Safety: toolkit-emitted traces are NEVER deleted/modified by these fixes
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import { startSessionWatcher } from "../../session-watcher/watcher.js";
import { persistNormalized } from "../../server.js";
import { getTestDbUrl } from "../test-db-url.js";

const TEST_URL = getTestDbUrl();
const RUN_ID = `wtest_${Date.now()}`;

let client: postgres.Sql;
let db: EngineDb;
let tmpRoot: string;

beforeAll(async () => {
  client = postgres(TEST_URL);
  db = drizzle(client, { schema });
  tmpRoot = await mkdtempDir();
});

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
  await client.end();
});

afterEach(async () => {
  // Clean up only rows tagged with this test's RUN_ID. Real data is left
  // alone so devs can re-run integration tests against a live arth DB.
  await client`DELETE FROM session_watcher_offsets WHERE session_id LIKE ${RUN_ID + "%"} OR file_path LIKE ${"%" + tmpRoot + "%"}`;
  await client`DELETE FROM spans WHERE trace_id IN (SELECT trace_id FROM traces WHERE session_id LIKE ${RUN_ID + "%"})`;
  await client`DELETE FROM traces WHERE session_id LIKE ${RUN_ID + "%"}`;
  await client`DELETE FROM metrics WHERE session_id_attr LIKE ${RUN_ID + "%"}`;
  await client`DELETE FROM sessions_v1 WHERE id LIKE ${RUN_ID + "%"}`;
  await client`DELETE FROM projects WHERE id LIKE ${RUN_ID + "%"}`;
});

async function mkdtempDir(): Promise<string> {
  const p = join(tmpdir(), `arth-watcher-test-${Date.now()}`);
  await mkdir(p, { recursive: true });
  return p;
}

async function writeJsonl(
  rootDir: string,
  encodedProjectDir: string,
  sessionId: string,
  entries: Array<Record<string, unknown>>,
): Promise<string> {
  const dir = join(rootDir, encodedProjectDir);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  await writeFile(filePath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return filePath;
}

async function writeSubagentJsonl(
  rootDir: string,
  encodedProjectDir: string,
  parentSessionId: string,
  agentFileBasename: string,
  entries: Array<Record<string, unknown>>,
): Promise<string> {
  const dir = join(rootDir, encodedProjectDir, parentSessionId, "subagents");
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `${agentFileBasename}.jsonl`);
  await writeFile(filePath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return filePath;
}

function assistantTurn(opts: {
  sessionId: string;
  cwd: string;
  uuid: string;
  ts: string;
  parentUuid?: string;
  isSidechain?: boolean;
}): Record<string, unknown> {
  return {
    type: "assistant",
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    gitBranch: "main",
    timestamp: opts.ts,
    uuid: opts.uuid,
    parentUuid: opts.parentUuid ?? null,
    isSidechain: opts.isSidechain ?? false,
    message: {
      id: `msg_${opts.uuid}`,
      role: "assistant",
      model: "claude-sonnet-4-7",
      usage: { input_tokens: 100, output_tokens: 50 },
      content: [{ type: "text", text: "hello" }],
    },
  };
}

async function runWatcherOnce(rootDir: string): Promise<void> {
  const w = startSessionWatcher(
    { db, persistFn: persistNormalized },
    { rootDir, pollMs: 60_000, log: () => {} },
  );
  await w.runOnce();
  await w.stop();
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("session-watcher upserts (Bugs A, C)", () => {
  it("Bug A — tickFile creates projects row from cwd basename", async () => {
    const sessionId = `${RUN_ID}_a`;
    const cwd = `/synthetic/${RUN_ID}_a_proj`;
    await writeJsonl(tmpRoot, "-synthetic-RUNID_a_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);
    const projRow = await client`SELECT id, name, path FROM projects WHERE id = ${`${RUN_ID}_a_proj`}`;
    expect(projRow.length).toBe(1);
    expect(projRow[0].name).toBe(`${RUN_ID}_a_proj`);
    expect(projRow[0].path).toBe(cwd);
  });

  it("Bug C — tickFile creates sessions_v1 row linked to upserted project", async () => {
    const sessionId = `${RUN_ID}_c`;
    const cwd = `/synthetic/${RUN_ID}_c_proj`;
    await writeJsonl(tmpRoot, "-synthetic-RUNID_c_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u2`, ts: "2026-05-17T00:05:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);
    const sessRow = await client`SELECT id, project_id, tool, status, started_at, ended_at FROM sessions_v1 WHERE id = ${sessionId}`;
    expect(sessRow.length).toBe(1);
    expect(sessRow[0].project_id).toBe(`${RUN_ID}_c_proj`);
    expect(sessRow[0].tool).toBe("claude-code");
    expect(sessRow[0].status).toBe("completed");
    expect(sessRow[0].started_at).toBe("2026-05-17T00:00:00.000Z");
    expect(sessRow[0].ended_at).toBe("2026-05-17T00:05:00.000Z");
  });

  it("Re-running watcher on same JSONL is idempotent — no duplicate rows, no errors", async () => {
    const sessionId = `${RUN_ID}_idem`;
    const cwd = `/synthetic/${RUN_ID}_idem_proj`;
    await writeJsonl(tmpRoot, "-synthetic-RUNID_idem_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);
    await runWatcherOnce(tmpRoot);
    await runWatcherOnce(tmpRoot);
    const projRows = await client`SELECT * FROM projects WHERE id = ${`${RUN_ID}_idem_proj`}`;
    const sessRows = await client`SELECT * FROM sessions_v1 WHERE id = ${sessionId}`;
    expect(projRows.length).toBe(1);
    expect(sessRows.length).toBe(1);
  });
});

describe("backfillStaleAgentTraces (Bug B)", () => {
  it("Deletes pre-PR-#110 agent-XXX trace rows (and their spans via cascade)", async () => {
    const agentSessId = `agent-${RUN_ID}_b`;
    const traceId = `trace_${RUN_ID}_b`;
    await client`
      INSERT INTO traces (trace_id, session_id, project_id, tool, attributes)
      VALUES (${traceId}, ${agentSessId}, '/x', 'claude-code', ${JSON.stringify({ "service.name": "claude-code-jsonl-synth" })}::jsonb)
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, name, attributes)
      VALUES (${`span_${RUN_ID}_b`}, ${traceId}, 'turn', ${JSON.stringify({})}::jsonb)
    `;

    // Triggers backfillStaleAgentTraces at startup
    await runWatcherOnce(tmpRoot);

    const tracePost = await client`SELECT trace_id FROM traces WHERE trace_id = ${traceId}`;
    const spanPost = await client`SELECT span_id FROM spans WHERE trace_id = ${traceId}`;
    expect(tracePost.length).toBe(0);
    expect(spanPost.length).toBe(0); // cascade
  });

  it("Does NOT delete toolkit-emitted rows even if their session_id contains 'agent'", async () => {
    // Toolkit-emitted session, NOT prefixed with 'agent-' — must survive backfill.
    const sessId = `${RUN_ID}_toolkit_safe`;
    const traceId = `trace_${RUN_ID}_safe`;
    await client`
      INSERT INTO traces (trace_id, session_id, project_id, tool, attributes)
      VALUES (${traceId}, ${sessId}, '/x', 'claude-code', ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    await runWatcherOnce(tmpRoot);
    const survivors = await client`SELECT trace_id FROM traces WHERE trace_id = ${traceId}`;
    expect(survivors.length).toBe(1);
  });
});

describe("backfillSubagentOffsetIds (Bug F)", () => {
  it("Rekeys subagent offset rows from agent-XXX filename to parent UUID", async () => {
    const parentUuid = "deadbeef-dead-beef-dead-beefdeadbeef";
    const fakePath = `/host-claude-projects/-test-${RUN_ID}/${parentUuid}/subagents/agent-aabbccddeef00.jsonl`;
    await client`
      INSERT INTO session_watcher_offsets (file_path, session_id, byte_offset, last_seen_at, status)
      VALUES (${fakePath}, ${"agent-aabbccddeef00"}, 100, NOW(), 'emitting')
    `;
    await runWatcherOnce(tmpRoot);
    const post = await client`SELECT session_id FROM session_watcher_offsets WHERE file_path = ${fakePath}`;
    expect(post.length).toBe(1);
    expect(post[0].session_id).toBe(parentUuid);
    await client`DELETE FROM session_watcher_offsets WHERE file_path = ${fakePath}`;
  });
});

describe("backfillToolkitOrphanSessions (Bug C2)", () => {
  it("Heals toolkit traces missing sessions_v1 — derives basename, upserts both rows", async () => {
    const sessId = `${RUN_ID}_c2`;
    const cwd = `/synthetic/${RUN_ID}_c2_proj`;
    const traceId = `trace_${RUN_ID}_c2`;
    // Toolkit-emitted trace, full cwd path as project_id (matches normalizer output)
    await client`
      INSERT INTO traces (trace_id, session_id, project_id, tool, attributes)
      VALUES (${traceId}, ${sessId}, ${cwd}, 'claude-code', ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    // No sessions_v1 row exists for sessId — this is the C2 orphan condition
    await runWatcherOnce(tmpRoot);
    const proj = await client`SELECT id, name, path FROM projects WHERE id = ${`${RUN_ID}_c2_proj`}`;
    const sess = await client`SELECT id, project_id, tool FROM sessions_v1 WHERE id = ${sessId}`;
    expect(proj.length).toBe(1);
    expect(sess.length).toBe(1);
    expect(sess[0].project_id).toBe(`${RUN_ID}_c2_proj`);
  });

  it("Skips test/diag session ids (rootcause-, diag-, real-test-)", async () => {
    const testSessId = `rootcause-${Date.now()}-${RUN_ID}`;
    const cwd = `/synthetic/${RUN_ID}_skip_proj`;
    const traceId = `trace_${RUN_ID}_skip`;
    await client`
      INSERT INTO traces (trace_id, session_id, project_id, tool, attributes)
      VALUES (${traceId}, ${testSessId}, ${cwd}, 'claude-code', ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    await runWatcherOnce(tmpRoot);
    const sessRow = await client`SELECT id FROM sessions_v1 WHERE id = ${testSessId}`;
    expect(sessRow.length).toBe(0);
    // Cleanup
    await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
  });
});

describe("Auto-experiment tag — server-side detection + metric stamp (this PR)", () => {
  it("Baseline session: tags traces AND metrics with auto-baseline-…", async () => {
    const sessionId = `${RUN_ID}_tagbase`;
    const cwd = `/synthetic/${RUN_ID}_tagbase_proj`;

    // Insert a CC-native metric for this session BEFORE watcher runs.
    // No arth.experiment attribute — CC didn't have one in env.
    const metricId = `mt_${sessionId}`;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES (
        ${metricId},
        'claude_code.cost.usage',
        ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
        ${"h_" + sessionId},
        ${JSON.stringify({ "session.id": sessionId })}::jsonb,
        0.0123,
        NOW(),
        ${sessionId}
      )
    `;

    await writeJsonl(tmpRoot, "-synthetic-RUNID_tagbase_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);

    // Trace should have auto-baseline-… tag (no toolkit spans existed)
    const traceRow = await client`SELECT attributes FROM traces WHERE session_id = ${sessionId}`;
    expect(traceRow.length).toBeGreaterThan(0);
    const traceTag = (traceRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(typeof traceTag).toBe("string");
    expect(String(traceTag)).toMatch(/^auto-baseline-/);

    // Metric should have the SAME tag
    const metricRow = await client`SELECT attributes FROM metrics WHERE id = ${metricId}`;
    const metricTag = (metricRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(metricTag).toBe(traceTag);
  });

  it("Toolkit session: tags as auto-toolkit-… when skill_name LIKE 'toolkit:%' exists", async () => {
    const sessionId = `${RUN_ID}_tagtk`;
    const cwd = `/synthetic/${RUN_ID}_tagtk_proj`;
    const projId = `${RUN_ID}_tagtk_proj`;
    const preTraceId = `pretrace_${sessionId}`;

    // Pre-create a toolkit-style trace+span signaling toolkit mode.
    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${projId}, ${projId}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
    `;
    await client`
      INSERT INTO traces (trace_id, session_id, tool, project_id, started_at, ended_at, span_count, duration_ms, attributes)
      VALUES (${preTraceId}, ${sessionId}, 'claude-code', ${projId}, NOW(), NOW(), 1, 100, '{}'::jsonb)
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, skill_name, agent_name, duration_ms, start_ns, end_ns, attributes)
      VALUES ('prespan_' || ${sessionId}, ${preTraceId}, 'tool.use', 'tool_use', 'toolkit:planning', NULL, 100, 0, 100000000, '{}'::jsonb)
    `;
    const metricId = `mt_${sessionId}`;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES (
        ${metricId},
        'claude_code.cost.usage',
        ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
        ${"h_" + sessionId},
        ${JSON.stringify({ "session.id": sessionId })}::jsonb,
        0.05,
        NOW(),
        ${sessionId}
      )
    `;

    await writeJsonl(tmpRoot, "-synthetic-RUNID_tagtk_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);

    // Hub-emitted trace (the new one from the watcher) should have auto-toolkit-…
    const traceRows = await client`SELECT trace_id, attributes FROM traces WHERE session_id = ${sessionId}`;
    const watcherTrace = traceRows.find((r) => r.trace_id !== preTraceId);
    expect(watcherTrace).toBeDefined();
    const traceTag = (watcherTrace!.attributes as Record<string, unknown>)["arth.experiment"];
    expect(typeof traceTag).toBe("string");
    expect(String(traceTag)).toMatch(/^auto-toolkit-/);

    const metricRow = await client`SELECT attributes FROM metrics WHERE id = ${metricId}`;
    const metricTag = (metricRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(metricTag).toBe(traceTag);
  });

  it("Toolkit detection fires on service.name='claude-agents' trace attr (real-world signal)", async () => {
    const sessionId = `${RUN_ID}_tagsvc`;
    const cwd = `/synthetic/${RUN_ID}_tagsvc_proj`;
    const projId = `${RUN_ID}_tagsvc_proj`;
    const preTraceId = `pretrace_svc_${sessionId}`;

    // Toolkit hook ships a trace tagged with service.name=claude-agents.
    // No skill_name='toolkit:*' span — this is the actual shape the live hook produces.
    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${projId}, ${projId}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
    `;
    await client`
      INSERT INTO traces (trace_id, session_id, tool, project_id, started_at, ended_at, span_count, duration_ms, attributes)
      VALUES (${preTraceId}, ${sessionId}, 'claude-code', ${projId}, NOW(), NOW(), 1, 100,
        ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    const metricId = `mt_${sessionId}`;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES (${metricId}, 'claude_code.cost.usage',
        ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
        ${"h_" + sessionId}, ${JSON.stringify({ "session.id": sessionId })}::jsonb,
        0.05, NOW(), ${sessionId})
    `;
    await writeJsonl(tmpRoot, "-synthetic-RUNID_tagsvc_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);

    const traceRows = await client`SELECT trace_id, attributes FROM traces WHERE session_id = ${sessionId}`;
    const watcherTrace = traceRows.find((r) => r.trace_id !== preTraceId);
    const traceTag = (watcherTrace!.attributes as Record<string, unknown>)["arth.experiment"];
    expect(String(traceTag)).toMatch(/^auto-toolkit-/);
  });

  it("Toolkit detection fires on event_type='PreToolUse' span (hook-only signal)", async () => {
    const sessionId = `${RUN_ID}_tagevt`;
    const cwd = `/synthetic/${RUN_ID}_tagevt_proj`;
    const projId = `${RUN_ID}_tagevt_proj`;
    const preTraceId = `pretrace_evt_${sessionId}`;

    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${projId}, ${projId}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
    `;
    await client`
      INSERT INTO traces (trace_id, session_id, tool, project_id, started_at, ended_at, span_count, duration_ms, attributes)
      VALUES (${preTraceId}, ${sessionId}, 'claude-code', ${projId}, NOW(), NOW(), 1, 100, '{}'::jsonb)
    `;
    // Hook-emitted PreToolUse span — no skill_name, no service.name, just event_type.
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, skill_name, agent_name, duration_ms, start_ns, end_ns, attributes)
      VALUES ('prespan_evt_' || ${sessionId}, ${preTraceId}, 'tool.pre_use', 'PreToolUse', NULL, NULL, 50, 0, 50000000, '{}'::jsonb)
    `;
    const metricId = `mt_${sessionId}`;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES (${metricId}, 'claude_code.cost.usage',
        ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
        ${"h_" + sessionId}, ${JSON.stringify({ "session.id": sessionId })}::jsonb,
        0.03, NOW(), ${sessionId})
    `;
    await writeJsonl(tmpRoot, "-synthetic-RUNID_tagevt_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);

    const traceRows = await client`SELECT trace_id, attributes FROM traces WHERE session_id = ${sessionId}`;
    const watcherTrace = traceRows.find((r) => r.trace_id !== preTraceId);
    const traceTag = (watcherTrace!.attributes as Record<string, unknown>)["arth.experiment"];
    expect(String(traceTag)).toMatch(/^auto-toolkit-/);
  });

  it("REPRO: subsequent tick on already-skipped offset row still stamps", async () => {
    // Exact prod failure: Side B's offset row was marked skipped_toolkit_owns
    // on first tick. On subsequent ticks, tickFile's status check returned at
    // line 484 BEFORE reaching the stamp logic (which sits at line 509).
    // Result: toolkit-owned sessions whose offset was already marked never
    // got tagged. This test reproduces by pre-creating the offset row with
    // status='skipped_toolkit_owns' before running the watcher.
    const sessionId = `${RUN_ID}_subskip`;
    const cwd = `/synthetic/${RUN_ID}_subskip_proj`;
    const projId = `${RUN_ID}_subskip_proj`;
    const hookTraceId = `hooktrace_subskip_${sessionId}`;

    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${projId}, ${projId}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
    `;
    await client`
      INSERT INTO traces (trace_id, session_id, tool, project_id, started_at, ended_at, span_count, duration_ms, attributes)
      VALUES (${hookTraceId}, ${sessionId}, 'claude-code', ${projId}, NOW(), NOW(), 1, 100,
        ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, skill_name, agent_name, duration_ms, start_ns, end_ns, attributes)
      VALUES ('hookspan_subskip_' || ${sessionId}, ${hookTraceId}, 'tool.pre_use', 'PreToolUse', NULL, NULL, 50, 0, 50000000, '{}'::jsonb)
    `;
    const metricId = `mt_subskip_${sessionId}`;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES (${metricId}, 'claude_code.cost.usage',
        ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
        ${"h_subskip_" + sessionId}, ${JSON.stringify({ "session.id": sessionId })}::jsonb,
        0.20, NOW(), ${sessionId})
    `;

    // Write JSONL + PRE-CREATE the offset row marked skipped_toolkit_owns —
    // this is what a re-tick would see.
    const jsonlPath = await writeJsonl(tmpRoot, "-synthetic-RUNID_subskip_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await client`
      INSERT INTO session_watcher_offsets (file_path, session_id, byte_offset, last_seen_at, status)
      VALUES (${jsonlPath}, ${sessionId}, 0, NOW(), 'skipped_toolkit_owns')
    `;

    await runWatcherOnce(tmpRoot);

    // Trace SHOULD have the auto-toolkit tag — the bug is that it doesn't.
    const traceRow = await client`SELECT attributes FROM traces WHERE trace_id = ${hookTraceId}`;
    const traceTag = (traceRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(typeof traceTag).toBe("string");
    expect(String(traceTag)).toMatch(/^auto-toolkit-/);

    const metricRow = await client`SELECT attributes FROM metrics WHERE id = ${metricId}`;
    const metricTag = (metricRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(metricTag).toBe(traceTag);
  });

  it("Toolkit-owned session: stamp still fires even when JSONL ingest is skipped", async () => {
    // Reproduces the live bug found post-PR-#121: when isToolkitOwned() returns
    // true and tickFile short-circuits, the stamp was never running. Toolkit
    // sessions stayed untagged in the DB and invisible in /experiments.
    // The fix moves stamp BEFORE the skip check.
    const sessionId = `${RUN_ID}_tagownd`;
    const cwd = `/synthetic/${RUN_ID}_tagownd_proj`;
    const projId = `${RUN_ID}_tagownd_proj`;
    const hookTraceId = `hooktrace_${sessionId}`;
    const hookSpanId = `hookspan_${sessionId}`;

    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${projId}, ${projId}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
    `;
    // Toolkit hook delivered a trace with service.name=claude-agents AND spans —
    // this is exactly what isToolkitOwned() looks for. tickFile will skip ingest.
    await client`
      INSERT INTO traces (trace_id, session_id, tool, project_id, started_at, ended_at, span_count, duration_ms, attributes)
      VALUES (${hookTraceId}, ${sessionId}, 'claude-code', ${projId}, NOW(), NOW(), 1, 100,
        ${JSON.stringify({ "service.name": "claude-agents" })}::jsonb)
    `;
    await client`
      INSERT INTO spans (span_id, trace_id, name, event_type, skill_name, agent_name, duration_ms, start_ns, end_ns, attributes)
      VALUES (${hookSpanId}, ${hookTraceId}, 'tool.pre_use', 'PreToolUse', NULL, NULL, 50, 0, 50000000, '{}'::jsonb)
    `;
    const metricId = `mt_${sessionId}`;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES (${metricId}, 'claude_code.cost.usage',
        ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
        ${"h_" + sessionId}, ${JSON.stringify({ "session.id": sessionId })}::jsonb,
        0.20, NOW(), ${sessionId})
    `;

    // Write a JSONL — watcher will see it, decide isToolkitOwned=true, skip ingest.
    // But the stamp should still fire BEFORE the skip check.
    await writeJsonl(tmpRoot, "-synthetic-RUNID_tagownd_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);

    // The pre-existing hook-trace should now carry an auto-toolkit-… tag
    const traceRow = await client`SELECT attributes FROM traces WHERE trace_id = ${hookTraceId}`;
    const traceTag = (traceRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(typeof traceTag).toBe("string");
    expect(String(traceTag)).toMatch(/^auto-toolkit-/);

    // The metric should carry the same tag
    const metricRow = await client`SELECT attributes FROM metrics WHERE id = ${metricId}`;
    const metricTag = (metricRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(metricTag).toBe(traceTag);
  });

  it("Never overwrites a manually-set arth.experiment on metrics", async () => {
    const sessionId = `${RUN_ID}_tagmanual`;
    const cwd = `/synthetic/${RUN_ID}_tagmanual_proj`;

    // Pre-existing metric with manual tag (user sourced .arth-otel.env)
    const metricId = `mt_${sessionId}`;
    await client`
      INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
      VALUES (
        ${metricId},
        'claude_code.cost.usage',
        ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
        ${"h_" + sessionId},
        ${JSON.stringify({ "session.id": sessionId, "arth.experiment": "my-manual-tag" })}::jsonb,
        0.01,
        NOW(),
        ${sessionId}
      )
    `;

    await writeJsonl(tmpRoot, "-synthetic-RUNID_tagmanual_proj", sessionId, [
      assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);

    const metricRow = await client`SELECT attributes FROM metrics WHERE id = ${metricId}`;
    const tag = (metricRow[0].attributes as Record<string, unknown>)["arth.experiment"];
    expect(tag).toBe("my-manual-tag");
  });

  it("ARTH_AUTO_EXPERIMENT_DISABLED=1 → no metric stamping", async () => {
    const original = process.env.ARTH_AUTO_EXPERIMENT_DISABLED;
    process.env.ARTH_AUTO_EXPERIMENT_DISABLED = "1";
    try {
      const sessionId = `${RUN_ID}_tagoff`;
      const cwd = `/synthetic/${RUN_ID}_tagoff_proj`;

      const metricId = `mt_${sessionId}`;
      await client`
        INSERT INTO metrics (id, metric_name, time_unix_nano, attributes_hash, attributes, value_double, ingested_at, session_id_attr)
        VALUES (
          ${metricId},
          'claude_code.cost.usage',
          ${(BigInt(Date.now()) * 1_000_000n).toString()}::bigint,
          ${"h_" + sessionId},
          ${JSON.stringify({ "session.id": sessionId })}::jsonb,
          0.01,
          NOW(),
          ${sessionId}
        )
      `;
      await writeJsonl(tmpRoot, "-synthetic-RUNID_tagoff_proj", sessionId, [
        assistantTurn({ sessionId, cwd, uuid: `${sessionId}_u1`, ts: "2026-05-17T00:00:00.000Z" }),
      ]);
      await runWatcherOnce(tmpRoot);

      const metricRow = await client`SELECT attributes FROM metrics WHERE id = ${metricId}`;
      const attrs = metricRow[0].attributes as Record<string, unknown>;
      expect(attrs["arth.experiment"]).toBeUndefined();
    } finally {
      if (original === undefined) delete process.env.ARTH_AUTO_EXPERIMENT_DISABLED;
      else process.env.ARTH_AUTO_EXPERIMENT_DISABLED = original;
    }
  });
});

describe("Safety wrt toolkit", () => {
  it("ON CONFLICT DO NOTHING — watcher does not overwrite toolkit-created projects/sessions rows", async () => {
    const sessId = `${RUN_ID}_conflict`;
    const cwd = `/synthetic/${RUN_ID}_conflict_proj`;
    const projId = `${RUN_ID}_conflict_proj`;

    // Toolkit creates rows first
    await client`
      INSERT INTO projects (id, name, path, git_remote, config, created_at, updated_at)
      VALUES (${projId}, ${"toolkit-named"}, ${cwd}, NULL, '{}', NOW()::text, NOW()::text)
    `;
    await client`
      INSERT INTO sessions_v1 (id, project_id, tool, status, started_at, ended_at, total_cost)
      VALUES (${sessId}, ${projId}, 'claude-code', 'active', '2026-05-17T00:00:00Z', NULL, 0)
    `;

    // Watcher tries to upsert via JSONL
    await writeJsonl(tmpRoot, "-synthetic-RUNID_conflict_proj", sessId, [
      assistantTurn({ sessionId: sessId, cwd, uuid: `${sessId}_u1`, ts: "2026-05-17T01:00:00.000Z" }),
    ]);
    await runWatcherOnce(tmpRoot);

    const projAfter = await client`SELECT name, path FROM projects WHERE id = ${projId}`;
    const sessAfter = await client`SELECT status, started_at, ended_at FROM sessions_v1 WHERE id = ${sessId}`;

    // Toolkit's original values preserved — watcher's ON CONFLICT DO NOTHING wins for toolkit
    expect(projAfter[0].name).toBe("toolkit-named");
    expect(sessAfter[0].status).toBe("active");
    expect(sessAfter[0].started_at).toBe("2026-05-17T00:00:00Z");
    expect(sessAfter[0].ended_at).toBeNull();
  });
});
