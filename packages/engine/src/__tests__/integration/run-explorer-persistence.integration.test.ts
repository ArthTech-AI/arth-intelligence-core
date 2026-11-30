/**
 * Integration tests for Run Explorer persistence (plan B1, B4, B4b, B6b, SC-20).
 * Needs an explicit DATABASE_URL (see test-db-url.ts); skipped when unset.
 * Uses unique ids and deletes only its own rows.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { mkdir, writeFile, rm, mkdtemp } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import { getTestDbUrl, hasTestDb } from "../test-db-url.js";
import { startSessionWatcher } from "../../session-watcher/watcher.js";
import { app, persistNormalized } from "../../server.js";
import { extractTurns } from "../../run-explorer/extract-turns.js";
import {
  upsertTurnFacts,
  loadTurnFacts,
  ingestTranscriptText,
  backfillTurnFacts,
  turnFactsState,
} from "../../run-explorer/turn-facts.js";
import { buildRunTimeline, loadEvalLabel } from "../../run-explorer/read-model.js";
import { clearTranscriptCache, transcriptCacheStats } from "../../run-explorer/transcript-cache.js";
import { clearIngestMemo } from "../../run-explorer/turn-facts.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixDir = join(here, "..", "fixtures", "run-explorer");
const migrationSql = readFileSync(join(here, "..", "..", "..", "drizzle", "0018_turn_facts.sql"), "utf8");
const fixture = (n: string): string => readFileSync(join(fixDir, n), "utf8");

const U = `rxp-${Date.now()}`;
let client: postgres.Sql;
let db: EngineDb;
let tmpRoot: string;

describe.skipIf(!hasTestDb())("run-explorer persistence (integration)", () => {
  beforeAll(async () => {
    client = postgres(getTestDbUrl());
    db = drizzle(client, { schema });
    tmpRoot = await mkdtemp(join(tmpdir(), "rx-persist-"));
  });

  afterEach(async () => {
    await client`DELETE FROM turn_facts WHERE session_id LIKE ${U + "%"}`;
    await client`DELETE FROM session_watcher_offsets WHERE session_id LIKE ${U + "%"}`;
    await client`DELETE FROM spans WHERE trace_id IN (SELECT trace_id FROM traces WHERE session_id LIKE ${U + "%"})`;
    await client`DELETE FROM traces WHERE session_id LIKE ${U + "%"}`;
    await client`DELETE FROM metrics WHERE session_id_attr LIKE ${U + "%"}`;
    await client`DELETE FROM sessions_v1 WHERE id LIKE ${U + "%"}`;
    await client`DELETE FROM projects WHERE id LIKE ${U + "%"}`;
  });

  afterAll(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
    await client.end();
  });

  // ── B1 ──────────────────────────────────────────────────────────────────────
  describe("0018_turn_facts.sql", () => {
    it("applies twice without error and matches the db:push schema (columns, nullability, indexes)", async () => {
      const sch = `rx_mig_${Date.now()}`;
      const stmts = migrationSql
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      await client.unsafe(`CREATE SCHEMA ${sch}`);
      try {
        for (let pass = 0; pass < 2; pass++) {
          await client.begin(async (tx) => {
            await tx.unsafe(`SET LOCAL search_path TO ${sch}`);
            await tx.unsafe("SET LOCAL client_min_messages TO warning");
            for (const s of stmts) await tx.unsafe(s);
          });
        }
        const cols = async (schemaName: string) =>
          client<{ column_name: string; data_type: string; is_nullable: string }[]>`
            SELECT column_name, data_type, is_nullable FROM information_schema.columns
            WHERE table_schema = ${schemaName} AND table_name = 'turn_facts' ORDER BY column_name`;
        const idx = async (schemaName: string) =>
          client<{ indexname: string }[]>`
            SELECT indexname FROM pg_indexes WHERE schemaname = ${schemaName} AND tablename = 'turn_facts' ORDER BY indexname`;
        const migrated = await cols(sch);
        expect(migrated.length).toBe(18);
        expect([...migrated]).toEqual([...(await cols("public"))]);
        expect((await idx(sch)).map((r) => r.indexname)).toEqual((await idx("public")).map((r) => r.indexname));
        // The migration also leaves a usable table: the unique key rejects a duplicate.
        let dup: { code?: string } | null = null;
        await client
          .begin(async (tx) => {
            await tx.unsafe(`SET LOCAL search_path TO ${sch}`);
            const ins = `INSERT INTO turn_facts (session_id, message_id, ts_first, ts_last, model) VALUES ('s','m',now(),now(),'x')`;
            await tx.unsafe(ins);
            try {
              await tx.unsafe(ins);
            } catch (e) {
              dup = e as { code?: string };
            }
            throw new Error("rollback");
          })
          .catch(() => undefined);
        expect(dup).not.toBeNull();
        expect((dup as { code?: string } | null)?.code).toBe("23505");
      } finally {
        await client.unsafe(`DROP SCHEMA ${sch} CASCADE`);
      }
    });
  });

  // ── SC-20 ───────────────────────────────────────────────────────────────────
  describe("SC-20: idempotent re-ingest and last-line-wins upsert", () => {
    const snapshot = async (sid: string) =>
      (await loadTurnFacts(db, sid)).map((t) => JSON.stringify(t));

    it("ingesting the same transcript twice leaves identical rows (same count, same values)", async () => {
      const sid = `${U}-a`;
      const text = fixture("plain-multiline.jsonl");
      const expected = extractTurns(text).turns;
      await ingestTranscriptText(db, sid, text);
      const first = await snapshot(sid);
      await ingestTranscriptText(db, sid, text);
      await ingestTranscriptText(db, sid, text);
      expect(await snapshot(sid)).toEqual(first);
      expect(first).toHaveLength(expected.length);
      const loaded = await loadTurnFacts(db, sid);
      expect(loaded.map((t) => t.messageId)).toEqual(expected.map((t) => t.messageId));
      expect(loaded[0]).toMatchObject({ output: 500, cacheWrite5m: 1000, cacheWrite1h: 2000, requestId: "req_A01" });
      expect(loaded[0]!.routingLine).toContain("\u{1F500} Routing:");
    });

    it("null 5m/1h split persists as NULL (split unavailable), not 0", async () => {
      const sid = `${U}-b`;
      await ingestTranscriptText(db, sid, fixture("old-no-split.jsonl"));
      const loaded = await loadTurnFacts(db, sid);
      expect(loaded[0]).toMatchObject({ cacheCreation: 300, cacheWrite5m: null, cacheWrite1h: null });
    });

    it("partial slices in any order converge: ts_first earliest, ts_last latest, last line's usage, routing line kept", async () => {
      const sid = `${U}-c`;
      const base = extractTurns(fixture("plain-multiline.jsonl")).turns[0]!; // msg_A01
      const early = { ...base, tsFirst: "2026-11-01T10:00:02.000Z", tsLast: "2026-11-01T10:00:02.000Z", output: 10, routingLine: null };
      const late = { ...base, tsFirst: "2026-11-01T10:00:04.000Z", tsLast: "2026-11-01T10:00:04.000Z", output: 500, routingLine: "\u{1F500} Routing: x" };
      // order 1: early then late; order 2: late then early (replay)
      await upsertTurnFacts(db, sid, [early]);
      await upsertTurnFacts(db, sid, [late]);
      const a = (await loadTurnFacts(db, sid))[0]!;
      await client`DELETE FROM turn_facts WHERE session_id = ${sid}`;
      await upsertTurnFacts(db, sid, [late]);
      await upsertTurnFacts(db, sid, [early]);
      const b = (await loadTurnFacts(db, sid))[0]!;
      // Everything converges except usage_disagree: in-order growth (10 -> 500) is a disagreement, while a
      // STALE out-of-order slice never flips it (A12).
      expect({ ...b, usageDisagree: a.usageDisagree }).toEqual(a);
      expect(a.usageDisagree).toBe(true);
      expect(b.usageDisagree).toBe(false);
      expect(a).toMatchObject({
        tsFirst: "2026-11-01T10:00:02.000Z",
        tsLast: "2026-11-01T10:00:04.000Z",
        output: 500,
        routingLine: "\u{1F500} Routing: x",
      });
    });

    it("sessions are isolated: the same message_id under two sessions gives two rows", async () => {
      const text = fixture("old-no-split.jsonl");
      await ingestTranscriptText(db, `${U}-d1`, text);
      await ingestTranscriptText(db, `${U}-d2`, text);
      expect((await turnFactsState(db, `${U}-d1`)).count).toBe(2);
      expect((await turnFactsState(db, `${U}-d2`)).count).toBe(2);
    });
  });

  // ── B4 ──────────────────────────────────────────────────────────────────────
  describe("B4: watcher upsert", () => {
    function turn(sid: string, n: number, usageOutput = 50): Record<string, unknown> {
      return {
        type: "assistant",
        sessionId: sid,
        cwd: `/synthetic/${sid}`,
        timestamp: `2026-11-01T10:00:0${n}.000Z`,
        uuid: `${sid}-u${n}`,
        parentUuid: n === 1 ? null : `${sid}-u${n - 1}`,
        isSidechain: false,
        requestId: `req_${n}`,
        message: {
          id: `msg_${sid}_${n}`,
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 100,
            output_tokens: usageOutput,
            cache_read_input_tokens: 10,
            cache_creation_input_tokens: 20,
            cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 0 },
          },
          content: [{ type: "text", text: "x" }],
        },
      };
    }

    async function writeSession(sid: string, entries: Array<Record<string, unknown>>): Promise<void> {
      const dir = join(tmpRoot, `-synthetic-${sid}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${sid}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    }

    async function runWatcher(): Promise<void> {
      const w = startSessionWatcher({ db, persistFn: persistNormalized }, { rootDir: tmpRoot, pollMs: 60_000, log: () => {} });
      await w.runOnce();
      await w.stop();
    }

    it("a plain session gets turn_facts rows; a second tick adds none", async () => {
      const sid = `${U}-w1`;
      await writeSession(sid, [turn(sid, 1), turn(sid, 2)]);
      await runWatcher();
      expect((await loadTurnFacts(db, sid)).map((t) => t.messageId)).toEqual([`msg_${sid}_1`, `msg_${sid}_2`]);
      await runWatcher();
      expect((await turnFactsState(db, sid)).count).toBe(2);
    });

    it("a toolkit-owned (cost-only) session gets rows too", async () => {
      const sid = `${U}-w2`;
      const traceId = `${U}-w2-trace`;
      await db.insert(schema.traces).values({ traceId, sessionId: sid, attributes: { "service.name": "claude-agents" } });
      await db.insert(schema.spans).values({ spanId: `${U}-w2-span`, traceId, name: "hook" });
      await writeSession(sid, [turn(sid, 1), turn(sid, 2), turn(sid, 3)]);
      await runWatcher();
      const [off] = await client`SELECT status FROM session_watcher_offsets WHERE session_id = ${sid}`;
      expect(off!["status"]).toBe("emitting_cost_only");
      const rows = await loadTurnFacts(db, sid);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({ model: "claude-sonnet-4-6", input: 100, cacheRead: 10, cacheCreation: 20, requestId: "req_1" });
    });

    it("lines appended on a later tick update the same row (last line wins) without duplicating", async () => {
      const sid = `${U}-w3`;
      await writeSession(sid, [turn(sid, 1, 5)]);
      await runWatcher();
      const dir = join(tmpRoot, `-synthetic-${sid}`);
      const grown = { ...turn(sid, 1, 400), uuid: `${sid}-u1b`, timestamp: "2026-11-01T10:00:09.000Z" };
      await writeFile(join(dir, `${sid}.jsonl`), [turn(sid, 1, 5), grown].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
      await runWatcher();
      const rows = await loadTurnFacts(db, sid);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ output: 400, tsFirst: "2026-11-01T10:00:01.000Z", tsLast: "2026-11-01T10:00:09.000Z" });
    });
  });

  // ── B4b ─────────────────────────────────────────────────────────────────────
  describe("B4b: backfill bounded to the last N days", () => {
    it("ingests recent transcripts, skips old ones, and is idempotent", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-backfill-"));
      try {
        const recentSid = `${U}-bf-recent`;
        const oldSid = `${U}-bf-old`;
        const mk = async (sid: string, ageDays: number): Promise<void> => {
          const text = fixture("old-no-split.jsonl").split("00000000-0000-4000-8000-000000000002").join(sid);
          const dir = join(root, "-p");
          await mkdir(dir, { recursive: true });
          const f = join(dir, `${sid}.jsonl`);
          await writeFile(f, text);
          const t = new Date(Date.now() - ageDays * 86_400_000);
          const { utimes } = await import("node:fs/promises");
          await utimes(f, t, t);
        };
        await mk(recentSid, 1);
        await mk(oldSid, 30);
        const r1 = await backfillTurnFacts(db, root, 14, () => {});
        expect(r1.files).toBe(1);
        expect((await turnFactsState(db, recentSid)).count).toBe(2);
        expect((await turnFactsState(db, oldSid)).count).toBe(0);
        const r2 = await backfillTurnFacts(db, root, 14, () => {});
        expect(r2.files).toBe(1);
        expect((await turnFactsState(db, recentSid)).count).toBe(2);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  // ── B6b ─────────────────────────────────────────────────────────────────────
  describe("B6b: read model on turn_facts", () => {
    const place = async (root: string, sid: string, fixtureName: string): Promise<void> => {
      const dir = join(root, "-p");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${sid}.jsonl`), fixture(fixtureName));
    };

    it("on-demand ingests, then serves turns from turn_facts identical to the JSONL-only timeline", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-b6b-"));
      try {
        const sid = `${U}-r1`;
        await place(root, sid, "plain-multiline.jsonl");
        const now = new Date("2026-11-29T00:00:00Z");
        const jsonlOnly = await buildRunTimeline(null, sid, { projectsDir: root, now });
        expect((await turnFactsState(db, sid)).count).toBe(0);
        const withDb = await buildRunTimeline(db, sid, { projectsDir: root, now });
        expect((await turnFactsState(db, sid)).count).toBe(3);
        expect(withDb.turns).toEqual(jsonlOnly.turns);
        expect(withDb.total).toEqual(jsonlOnly.total);
        expect(withDb.firstRun).toBe(false);
        expect(withDb.quality.audit.missingTurns).toBe(0);
        // re-run: no change (SC-20 through the read model)
        expect((await buildRunTimeline(db, sid, { projectsDir: root, now })).turns).toEqual(jsonlOnly.turns);
        expect((await turnFactsState(db, sid)).count).toBe(3);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("speed and missing cache fields are stored, so the facts path prices them with the transcript DELETED", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-b6b-fast-"));
      try {
        const sidFast = `${U}-r2`;
        await place(root, sidFast, "fast-priced.jsonl");
        const fast = await buildRunTimeline(db, sidFast, { projectsDir: root });
        expect((await turnFactsState(db, sidFast)).count).toBe(5);
        const c0 = fast.turns[0]!.cost;
        expect(c0.kind === "usd" ? c0.usd : NaN).toBeCloseTo(48, 9);
        expect(fast.turns[4]!.cost).toEqual({ kind: "na", reason: "fast_rate_unpublished" });
        const sidAnom = `${U}-r2b`;
        await place(root, sidAnom, "cache-anomalies.jsonl");
        const anom = await buildRunTimeline(db, sidAnom, { projectsDir: root });
        const jsonl = await buildRunTimeline(null, sidAnom, { projectsDir: root });
        expect(anom.turns).toEqual(jsonl.turns);
        expect(anom.turns[2]!.cost).toEqual({ kind: "na", reason: "cache_creation_missing" });
        expect(anom.quality.audit.cacheAnomalies).toBe(4);

        // Stored as NULL / 'fast', not 0 / standard.
        const [raw] = await client`SELECT cache_creation_tok, cache_read_tok, speed FROM turn_facts WHERE session_id = ${sidAnom} AND message_id = 'msg_C03'`;
        expect(raw!["cache_creation_tok"]).toBeNull();
        expect(raw!["cache_read_tok"]).not.toBeNull();
        const [rawRead] = await client`SELECT cache_read_tok FROM turn_facts WHERE session_id = ${sidAnom} AND message_id = 'msg_C04'`;
        expect(rawRead!["cache_read_tok"]).toBeNull();
        const [rawFast] = await client`SELECT speed FROM turn_facts WHERE session_id = ${sidFast} AND message_id = 'msg_F01'`;
        expect(rawFast!["speed"]).toBe("fast");

        // Delete the transcripts: a known session is served from turn_facts alone and prices identically.
        const empty = await mkdtemp(join(tmpdir(), "rx-b6b-gone-"));
        try {
          const nowIso = new Date().toISOString();
          await db.insert(schema.projects).values({ id: `${U}-gp`, name: U, path: "/x", config: "{}", createdAt: nowIso, updatedAt: nowIso });
          await db.insert(schema.sessions).values([
            { id: sidFast, projectId: `${U}-gp`, tool: "claude-code", status: "completed", startedAt: nowIso },
            { id: sidAnom, projectId: `${U}-gp`, tool: "claude-code", status: "completed", startedAt: nowIso },
          ]);
          const fastGone = await buildRunTimeline(db, sidFast, { projectsDir: empty });
          expect(fastGone.turns).toEqual(fast.turns);
          const gc = fastGone.turns[0]!.cost;
          expect(gc.kind === "usd" ? gc.usd : NaN).toBeCloseTo(48, 9);
          const anomGone = await buildRunTimeline(db, sidAnom, { projectsDir: empty });
          expect(anomGone.turns).toEqual(anom.turns);
          expect(anomGone.turns[2]!.cost).toEqual({ kind: "na", reason: "cache_creation_missing" });
          expect(anomGone.turns[3]!.costSplit.cacheRead).toEqual({ kind: "na", reason: "cache_read_missing" });
          expect(anomGone.quality.audit.cacheAnomalies).toBe(4);
        } finally {
          await rm(empty, { recursive: true, force: true });
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("facts without a transcript are served when the session is known (sessions_v1)", async () => {
      const sid = `${U}-r3`;
      const empty = await mkdtemp(join(tmpdir(), "rx-b6b-empty-"));
      try {
        await ingestTranscriptText(db, sid, fixture("old-no-split.jsonl"));
        const now = new Date().toISOString();
        await db.insert(schema.projects).values({ id: `${U}-p`, name: U, path: "/x", config: "{}", createdAt: now, updatedAt: now });
        await db.insert(schema.sessions).values({ id: sid, projectId: `${U}-p`, tool: "claude-code", status: "completed", startedAt: now });
        const tl = await buildRunTimeline(db, sid, { projectsDir: empty });
        expect(tl.turns).toHaveLength(2);
        expect(tl.firstRun).toBe(false);
      } finally {
        await rm(empty, { recursive: true, force: true });
      }
    });

    it("A7: stored facts whose transcript is gone and whose session is unknown are SHOWN, labelled (history is never hidden)", async () => {
      const sid = `${U}-r4`;
      const empty = await mkdtemp(join(tmpdir(), "rx-b6b-orphan-"));
      try {
        await ingestTranscriptText(db, sid, fixture("old-no-split.jsonl"));
        expect((await turnFactsState(db, sid)).count).toBe(2);
        const tl = await buildRunTimeline(db, sid, { projectsDir: empty });
        expect(tl.turns).toHaveLength(2);
        expect(tl.firstRun).toBe(false);
        expect(tl.notices).toEqual(["transcript no longer on disk; showing stored facts"]);
        expect(tl.live).toBe(false);
        // with a transcript present there is no such notice
        await mkdir(join(empty, "-p"), { recursive: true });
        await writeFile(join(empty, "-p", `${sid}.jsonl`), fixture("old-no-split.jsonl"));
        expect((await buildRunTimeline(db, sid, { projectsDir: empty })).notices).toEqual([]);
      } finally {
        await rm(empty, { recursive: true, force: true });
      }
    });

    it("A8: stale facts (fewer rows than the transcript) are topped up by count/max(ts_last), whatever the file mtime or DB clock say", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-b6b-stale-"));
      try {
        const sid = `${U}-r5`;
        await place(root, sid, "plain-multiline.jsonl");
        const first = extractTurns(fixture("plain-multiline.jsonl")).turns.slice(0, 1);
        await upsertTurnFacts(db, sid, first); // 1 of 3 rows, ingested "after" the file was last written
        const { utimes } = await import("node:fs/promises");
        const old = new Date(Date.now() - 3_600_000);
        await utimes(join(root, "-p", `${sid}.jsonl`), old, old);
        clearIngestMemo();
        const tl = await buildRunTimeline(db, sid, { projectsDir: root });
        expect(tl.turns).toHaveLength(3); // the old mtime no longer fools the freshness check
        expect((await turnFactsState(db, sid)).count).toBe(3);
        expect(tl.quality.audit.missingTurns).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("A8: a touched file whose facts are already complete causes no write (no row version change)", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-b6b-touch-"));
      try {
        const sid = `${U}-r6`;
        await place(root, sid, "plain-multiline.jsonl");
        clearIngestMemo();
        await buildRunTimeline(db, sid, { projectsDir: root });
        const xmins = async () => (await client`SELECT message_id, xmin::text AS x FROM turn_facts WHERE session_id = ${sid} ORDER BY message_id`).map((r) => `${r["message_id"]}:${r["x"]}`);
        const before = await xmins();
        const { utimes } = await import("node:fs/promises");
        const future = new Date(Date.now() + 3_600_000);
        await utimes(join(root, "-p", `${sid}.jsonl`), future, future); // new mtime, same content
        clearIngestMemo();
        await buildRunTimeline(db, sid, { projectsDir: root });
        expect(await xmins()).toEqual(before);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  // ── 0018 full amendment: usage_disagree, routing_line COALESCE ──────────────
  describe("0018 amendment: stored flags and routing COALESCE", () => {
    it("usage_disagree is stored and shown on the facts path with the transcript DELETED", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-dis-"));
      const empty = await mkdtemp(join(tmpdir(), "rx-dis-gone-"));
      try {
        const sid = `${U}-ud`;
        await mkdir(join(root, "-p"), { recursive: true });
        await writeFile(join(root, "-p", `${sid}.jsonl`), fixture("usage-disagree.jsonl"));
        const live = await buildRunTimeline(db, sid, { projectsDir: root });
        expect(live.quality.audit.usageDisagreements).toBe(1);
        const [d1] = await client`SELECT usage_disagree FROM turn_facts WHERE session_id = ${sid} AND message_id = 'msg_D01'`;
        const [d2] = await client`SELECT usage_disagree FROM turn_facts WHERE session_id = ${sid} AND message_id = 'msg_D02'`;
        expect(d1!["usage_disagree"]).toBe(true);
        expect(d2!["usage_disagree"]).toBe(false);
        const now = new Date().toISOString();
        await db.insert(schema.projects).values({ id: `${U}-udp`, name: U, path: "/x", config: "{}", createdAt: now, updatedAt: now });
        await db.insert(schema.sessions).values({ id: sid, projectId: `${U}-udp`, tool: "claude-code", status: "completed", startedAt: now });
        const gone = await buildRunTimeline(db, sid, { projectsDir: empty });
        expect(gone.turns).toEqual(live.turns);
        expect(gone.quality.audit.usageDisagreements).toBe(1);
      } finally {
        await rm(root, { recursive: true, force: true });
        await rm(empty, { recursive: true, force: true });
      }
    });

    it("usage_disagree is sticky and also set when a re-ingest sees different stored usage", async () => {
      const sid = `${U}-ud2`;
      const t = extractTurns(fixture("old-no-split.jsonl")).turns[0]!;
      await upsertTurnFacts(db, sid, [t]);
      await upsertTurnFacts(db, sid, [t]); // identical replay: no flag
      expect((await client`SELECT usage_disagree FROM turn_facts WHERE session_id = ${sid}`)[0]!["usage_disagree"]).toBe(false);
      await upsertTurnFacts(db, sid, [{ ...t, output: t.output + 1, tsLast: "2026-11-29T00:00:00.000Z" }]);
      expect((await client`SELECT usage_disagree FROM turn_facts WHERE session_id = ${sid}`)[0]!["usage_disagree"]).toBe(true);
      await upsertTurnFacts(db, sid, [t]); // identical again: stays set
      expect((await client`SELECT usage_disagree FROM turn_facts WHERE session_id = ${sid}`)[0]!["usage_disagree"]).toBe(true);
    });

    it("routing_line uses COALESCE (ACKNOWLEDGED): a later slice without a trace never wipes a stored one", async () => {
      const sid = `${U}-rl`;
      const base = extractTurns(fixture("plain-multiline.jsonl")).turns[0]!;
      const at = (sec: string) => `2026-11-29T10:00:${sec}.000Z`;
      const line = "\u{1F500} Routing: a \u2192 b (Sonnet, 10x)";
      const get = async (): Promise<string | null> =>
        (await client`SELECT routing_line FROM turn_facts WHERE session_id = ${sid}`)[0]!["routing_line"] as string | null;
      await upsertTurnFacts(db, sid, [{ ...base, tsFirst: at("01"), tsLast: at("01"), routingLine: null }]);
      expect(await get()).toBeNull();
      await upsertTurnFacts(db, sid, [{ ...base, tsFirst: at("02"), tsLast: at("02"), routingLine: line }]);
      expect(await get()).toBe(line);
      // tool_use-only slice (null routing line): the stored trace survives
      await upsertTurnFacts(db, sid, [{ ...base, tsFirst: at("03"), tsLast: at("03"), routingLine: null }]);
      expect(await get()).toBe(line);
      // documented divergence: even a newer text block with no trace does not clear it on the DB path
      await upsertTurnFacts(db, sid, [{ ...base, tsFirst: at("04"), tsLast: at("04"), routingLine: null }]);
      expect(await get()).toBe(line);
    });
  });

  // ── Phase 2+3 red-team regressions ──────────────────────────────────────────
  describe("red-team: A1, A9, A11, A12, A14, A16", () => {
    const base = (): ReturnType<typeof extractTurns>["turns"][number] => extractTurns(fixture("plain-multiline.jsonl")).turns[0]!;
    const at = (sec: string): string => `2026-11-29T10:00:${sec}.000Z`;

    it("A1: a missing cache field is null in tokens and in cacheHitPct on the facts path, never 0", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-a1-"));
      const empty = await mkdtemp(join(tmpdir(), "rx-a1-gone-"));
      try {
        const sid = `${U}-a1`;
        await mkdir(join(root, "-p"), { recursive: true });
        await writeFile(join(root, "-p", `${sid}.jsonl`), fixture("cache-anomalies.jsonl"));
        const live = await buildRunTimeline(db, sid, { projectsDir: root });
        const now = new Date().toISOString();
        await db.insert(schema.projects).values({ id: `${U}-a1p`, name: U, path: "/x", config: "{}", createdAt: now, updatedAt: now });
        await db.insert(schema.sessions).values({ id: sid, projectId: `${U}-a1p`, tool: "claude-code", status: "completed", startedAt: now });
        const gone = await buildRunTimeline(db, sid, { projectsDir: empty }); // transcript deleted: facts only
        for (const tl of [live, gone]) {
          expect(tl.turns[2]!.tokens.cacheCreation).toBeNull(); // msg_C03: cache_creation_input_tokens missing
          expect(tl.turns[2]!.tokens.cacheRead).toBe(0); // reported as 0 by the transcript: a real 0
          expect(tl.turns[2]!.cacheHitPct).toBeNull();
          expect(tl.turns[3]!.tokens.cacheRead).toBeNull(); // msg_C04: cache_read_input_tokens missing
          expect(tl.turns[3]!.cacheHitPct).toBeNull();
          expect(tl.turns[4]!.cacheHitPct).not.toBeNull(); // msg_C05 is complete
        }
        expect(gone.turns).toEqual(live.turns);
      } finally {
        await rm(root, { recursive: true, force: true });
        await rm(empty, { recursive: true, force: true });
      }
    });

    it("A9: many concurrent upserts with overlapping ids in different input orders never fail (rows lock in one order)", async () => {
      const sid = `${U}-dl`;
      const t = base();
      const mk = (i: number) => ({ ...t, messageId: `msg_dl_${String(i).padStart(4, "0")}`, tsFirst: at("01"), tsLast: at("02") });
      const all = Array.from({ length: 300 }, (_, i) => mk(i));
      const shuffles = Array.from({ length: 12 }, (_, k) => (k % 2 === 0 ? [...all] : [...all].reverse()));
      const results = await Promise.allSettled(shuffles.map((b) => upsertTurnFacts(db, sid, b)));
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);
      expect((await turnFactsState(db, sid)).count).toBe(300);
    });

    it("A9: one deadlock is retried, a persistent failure propagates (never swallowed)", async () => {
      const t = base();
      const mkDb = (failures: number) => {
        let calls = 0;
        const db2 = {
          insert: () => ({
            values: () => ({
              onConflictDoUpdate: async () => {
                calls++;
                if (calls <= failures) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
              },
            }),
          }),
        } as unknown as EngineDb;
        return { db2, calls: () => calls };
      };
      const once = mkDb(1);
      await expect(upsertTurnFacts(once.db2, "s", [t])).resolves.toBe(1);
      expect(once.calls()).toBe(2);
      const twice = mkDb(2);
      await expect(upsertTurnFacts(twice.db2, "s", [t])).rejects.toThrow("deadlock detected");
      const other = { insert: () => ({ values: () => ({ onConflictDoUpdate: async () => { throw new Error("boom"); } }) }) } as unknown as EngineDb;
      await expect(upsertTurnFacts(other, "s", [t])).rejects.toThrow("boom"); // non-deadlock errors are not retried
    });

    it("A12: a stale slice never flips usage_disagree; a winning or tying slice with different usage does", async () => {
      const sid = `${U}-a12`;
      const t = base();
      const get = async (): Promise<boolean> => (await client`SELECT usage_disagree FROM turn_facts WHERE session_id = ${sid}`)[0]!["usage_disagree"] as boolean;
      await upsertTurnFacts(db, sid, [{ ...t, tsFirst: at("10"), tsLast: at("10"), output: 100 }]);
      await upsertTurnFacts(db, sid, [{ ...t, tsFirst: at("05"), tsLast: at("05"), output: 7 }]); // stale, different usage
      expect(await get()).toBe(false);
      await upsertTurnFacts(db, sid, [{ ...t, tsFirst: at("10"), tsLast: at("10"), output: 101 }]); // ties, different usage
      expect(await get()).toBe(true);
    });

    it("A14: re-ingesting unchanged rows does not rewrite them (row version and ingested_at stay put); real changes still do", async () => {
      const sid = `${U}-a14`;
      const t = base();
      const snap = async () => (await client`SELECT xmin::text AS x, ingested_at FROM turn_facts WHERE session_id = ${sid}`)[0]!;
      await upsertTurnFacts(db, sid, [t]);
      const a = await snap();
      await new Promise((r) => setTimeout(r, 20));
      await upsertTurnFacts(db, sid, [t]);
      await upsertTurnFacts(db, sid, [{ ...t, tsFirst: t.tsLast }]); // narrower first-timestamp: not earlier, no change
      const b = await snap();
      expect(b["x"]).toBe(a["x"]);
      expect(b["ingested_at"]).toEqual(a["ingested_at"]);
      await upsertTurnFacts(db, sid, [{ ...t, tsLast: "2026-11-02T00:00:00.000Z", output: t.output + 5 }]);
      expect((await snap())["x"]).not.toBe(a["x"]);
    });

    it("A16: on an equal ts_last the main-transcript copy wins; is_sidechain stays false if any copy is main", async () => {
      const t = base();
      const side = { ...t, isSidechain: true };
      const main = { ...t, isSidechain: false };
      const flag = async (sid: string): Promise<boolean> => (await client`SELECT is_sidechain FROM turn_facts WHERE session_id = ${sid}`)[0]!["is_sidechain"] as boolean;
      const orders: [string, (typeof t)[]][] = [["main-first", [main, side]], ["side-first", [side, main]]];
      for (const [name, order] of orders) {
        const sid = `${U}-a16-${name}`;
        for (const x of order) await upsertTurnFacts(db, sid, [x]);
        expect(await flag(sid), `sequential ${name}`).toBe(false);
      }
      const sid = `${U}-a16-batch`;
      await upsertTurnFacts(db, sid, [side, main]); // both copies in ONE batch
      expect(await flag(sid)).toBe(false);
      // a strictly newer sidechain copy does win (it is a different, later line)
      await upsertTurnFacts(db, sid, [{ ...side, tsLast: "2027-01-01T00:00:00.000Z" }]);
      expect(await flag(sid)).toBe(true);
    });

    it("A11: the 0018 SQL repairs a table created by an older shape of this migration (adds columns, drops NOT NULL/DEFAULT, keeps data)", async () => {
      const sch = `rx_a11_${Date.now()}`;
      const stmts = readFileSync(join(here, "..", "..", "..", "drizzle", "0018_turn_facts.sql"), "utf8")
        .split("--> statement-breakpoint")
        .map((x) => x.trim())
        .filter((x) => x.length > 0);
      await client.unsafe(`CREATE SCHEMA ${sch}`);
      try {
        await client.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL search_path TO ${sch}`);
          await tx.unsafe("SET LOCAL client_min_messages TO warning");
          // the ORIGINAL approved shape: cache columns NOT NULL DEFAULT 0, no speed / usage_disagree / routing_line
          await tx.unsafe(`CREATE TABLE turn_facts (
            id bigserial PRIMARY KEY, session_id text NOT NULL, message_id text NOT NULL, request_id text,
            ts_first timestamptz NOT NULL, ts_last timestamptz NOT NULL, model text NOT NULL,
            is_sidechain boolean NOT NULL DEFAULT false, input_tok bigint NOT NULL DEFAULT 0,
            cache_read_tok bigint NOT NULL DEFAULT 0, cache_creation_tok bigint NOT NULL DEFAULT 0,
            cache_write_5m_tok bigint, cache_write_1h_tok bigint, output_tok bigint NOT NULL DEFAULT 0,
            ingested_at timestamptz NOT NULL DEFAULT now())`);
          await tx.unsafe(`INSERT INTO turn_facts (session_id, message_id, ts_first, ts_last, model) VALUES ('s','m',now(),now(),'x')`);
          for (let pass = 0; pass < 2; pass++) for (const st of stmts) await tx.unsafe(st);
          const cols = await tx.unsafe<{ column_name: string; is_nullable: string; column_default: string | null }[]>(
            `SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_schema = '${sch}' AND table_name = 'turn_facts'`,
          );
          const by = Object.fromEntries(cols.map((c) => [c.column_name, c]));
          expect(Object.keys(by)).toEqual(expect.arrayContaining(["speed", "usage_disagree", "routing_line"]));
          expect(by["cache_read_tok"]).toMatchObject({ is_nullable: "YES", column_default: null });
          expect(by["cache_creation_tok"]).toMatchObject({ is_nullable: "YES", column_default: null });
          expect(by["usage_disagree"]).toMatchObject({ is_nullable: "NO" });
          const row = (await tx.unsafe(`SELECT cache_read_tok, usage_disagree FROM turn_facts`))[0]!;
          expect(row["cache_read_tok"]).toBe("0"); // existing data is kept as it was
          expect(row["usage_disagree"]).toBe(false);
          await tx.unsafe(`INSERT INTO turn_facts (session_id, message_id, ts_first, ts_last, model, cache_read_tok) VALUES ('s','m2',now(),now(),'x',NULL)`); // NULL now allowed
        });
      } finally {
        await client.unsafe(`DROP SCHEMA ${sch} CASCADE`);
      }
    });
  });

  // ── ATTACK-7: refresh cost ──────────────────────────────────────────────────
  describe("refresh cost: per-file cache, no writes on an unchanged GET, concurrency-safe", () => {
    it("an unchanged refresh parses nothing and writes nothing; a changed file re-parses and re-ingests only itself", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-refresh-"));
      try {
        const sid = `${U}-rf`;
        const dir = join(root, "-p");
        await mkdir(join(dir, sid, "subagents"), { recursive: true });
        await writeFile(join(dir, `${sid}.jsonl`), fixture("plain-multiline.jsonl"));
        await writeFile(join(dir, sid, "subagents", "agent-a.jsonl"), fixture("subagent.jsonl"));
        clearTranscriptCache();
        clearIngestMemo();
        await buildRunTimeline(db, sid, { projectsDir: root });
        expect(transcriptCacheStats()).toMatchObject({ hits: 0, misses: 2 });
        const stamp = async () => (await client`SELECT max(ingested_at) AS m, count(*)::int AS n FROM turn_facts WHERE session_id = ${sid}`)[0]!;
        const before = await stamp();
        await new Promise((r) => setTimeout(r, 25));
        for (let i = 0; i < 3; i++) await buildRunTimeline(db, sid, { projectsDir: root });
        expect(transcriptCacheStats()).toMatchObject({ hits: 6, misses: 2 }); // nothing re-parsed
        const same = await stamp();
        expect(same["m"]).toEqual(before["m"]); // no write happened
        expect(same["n"]).toBe(before["n"]);
        // grow ONE file: only it is re-parsed and re-ingested
        await new Promise((r) => setTimeout(r, 25));
        const extra = JSON.stringify({
          type: "assistant", uuid: "late-1", parentUuid: null, timestamp: "2026-11-01T11:00:00.000Z", isSidechain: false,
          message: { id: "msg_LATE", model: "claude-haiku-4-5", content: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
        });
        await writeFile(join(dir, `${sid}.jsonl`), fixture("plain-multiline.jsonl") + extra + "\n");
        const tl = await buildRunTimeline(db, sid, { projectsDir: root });
        expect(transcriptCacheStats()).toMatchObject({ misses: 3 }); // exactly one more parse
        expect(tl.turns.map((t) => t.messageId)).toContain("msg_LATE");
        expect((await stamp())["n"]).toBe(before["n"]! + 1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("concurrent cold calls do not double-ingest or fail (unique key)", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-conc-"));
      try {
        const sid = `${U}-cc`;
        await mkdir(join(root, "-p"), { recursive: true });
        await writeFile(join(root, "-p", `${sid}.jsonl`), fixture("plain-multiline.jsonl"));
        clearTranscriptCache();
        clearIngestMemo();
        const results = await Promise.all(Array.from({ length: 8 }, () => buildRunTimeline(db, sid, { projectsDir: root })));
        expect(await turnFactsState(db, sid)).toMatchObject({ count: 3 });
        for (const r of results) expect(r.turns).toHaveLength(3);
        expect(new Set(results.map((r) => JSON.stringify(r.turns))).size).toBe(1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("if the rows vanish while the memo says ingested, the next call heals instead of showing nothing", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-heal-"));
      try {
        const sid = `${U}-hl`;
        await mkdir(join(root, "-p"), { recursive: true });
        await writeFile(join(root, "-p", `${sid}.jsonl`), fixture("old-no-split.jsonl"));
        await buildRunTimeline(db, sid, { projectsDir: root });
        await client`DELETE FROM turn_facts WHERE session_id = ${sid}`;
        const tl = await buildRunTimeline(db, sid, { projectsDir: root });
        expect(tl.turns).toHaveLength(2);
        expect((await turnFactsState(db, sid)).count).toBe(2);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  // ── eval label end to end through the real routes ───────────────────────────
  describe("eval label through the real ingest routes (SC-15 path)", () => {
    const EVAL_TAG = "eval:rung0:rung0-fix-nullguard:cand-qwen38:qwen3.8-27b:1";

    function tracesPayload(sessionId: string): object {
      // SYNTHETIC traces payload: capture 5 contains no traces. It carries the real tag as a resource
      // attribute, exactly where Claude Code puts OTEL_RESOURCE_ATTRIBUTES, to prove the engine's
      // existing /v1/traces path stores it where loadEvalLabel reads it.
      return {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "claude-code" } },
                { key: "session.id", value: { stringValue: sessionId } },
                { key: "arth.experiment", value: { stringValue: EVAL_TAG } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: `${sessionId}`.replace(/[^0-9a-f]/g, "0").padEnd(32, "0").slice(0, 32),
                    spanId: "00000000000000a1",
                    name: "claude_code.interaction",
                    startTimeUnixNano: "1795941000000000000",
                    endTimeUnixNano: "1795941001000000000",
                    attributes: [{ key: "session.id", value: { stringValue: sessionId } }],
                    status: { code: 1 },
                  },
                ],
              },
            ],
          },
        ],
      };
    }

    it("a traces payload carrying the real capture-5 tag is stored by POST /v1/traces and linked by arth timeline's read model", async () => {
      const sid = `${U}-ev-e2e`.replace(/[^A-Za-z0-9_-]/g, "-");
      const res = await app.request("/v1/traces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(tracesPayload(sid)),
      });
      expect(res.status).toBe(202);
      const rows = await client`SELECT attributes->>'arth.experiment' AS tag FROM traces WHERE session_id = ${sid}`;
      expect(rows.map((r) => r["tag"])).toContain(EVAL_TAG);
      expect(await loadEvalLabel(db, sid)).toBe("cand-qwen38:qwen3.8-27b");
      const root = await mkdtemp(join(tmpdir(), "rx-ev-e2e-"));
      try {
        await mkdir(join(root, "-p"), { recursive: true });
        await writeFile(join(root, "-p", `${sid}.jsonl`), fixture("eval-arm-capture5.jsonl"));
        const tl = await buildRunTimeline(db, sid, { projectsDir: root });
        expect(tl.mode).toBe("eval_arm");
        expect(tl.evalArm).toEqual({ tag: "cand-qwen38:qwen3.8-27b", armSpec: "cand-qwen38:qwen3.8-27b", mainLoopOnClaude: false });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("B9: capture 5's real log records (scrubbed fixture) posted to POST /v1/logs link the label, with no traces at all", async () => {
      const logs = fixture("otlp-logs-t0.json");
      const tagged = JSON.parse(logs) as { resourceLogs: { scopeLogs: { logRecords: { attributes: { key: string; value: { stringValue?: string } }[] }[] }[] }[] };
      const c5Session = tagged.resourceLogs
        .flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords))
        .filter((l) => l.attributes.some((a) => a.key === "arth.experiment" && a.value.stringValue === EVAL_TAG))
        .map((l) => l.attributes.find((a) => a.key === "session.id")!.value.stringValue!)[0]!;
      try {
        await client`DELETE FROM otel_log_events WHERE session_id = ${c5Session}`;
        const tracesBefore = Number((await client`SELECT count(*)::int AS n FROM traces WHERE session_id = ${c5Session}`)[0]!["n"]);
        expect(tracesBefore).toBe(0);
        expect(await loadEvalLabel(db, c5Session)).toBeNull(); // before the logs arrive
        const r = await app.request("/v1/logs", { method: "POST", headers: { "Content-Type": "application/json" }, body: logs });
        expect(r.status).toBe(202);
        expect(await loadEvalLabel(db, c5Session)).toBe("cand-qwen38:qwen3.8-27b");
      } finally {
        await client`DELETE FROM otel_log_events WHERE session_id = ${c5Session}`;
      }
    });
  });

  // ── eval label from the DB ──────────────────────────────────────────────────
  describe("eval label from the persisted arth.experiment attribute", () => {
    const tag = (label: string): string => `eval:setx:task1:${label}:1`;

    it("reads an eval tag from traces.attributes and wires evalArm (SC-15 path)", async () => {
      const root = await mkdtemp(join(tmpdir(), "rx-eval-"));
      try {
        const sid = `${U}-e1`;
        await db.insert(schema.traces).values({ traceId: `${sid}-t`, sessionId: sid, attributes: { "arth.experiment": tag("qwen-lmstudio+bare-claude") } });
        const dir = join(root, "-p");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `${sid}.jsonl`), fixture("eval-arm-main-on-claude.jsonl"));
        const tl = await buildRunTimeline(db, sid, { projectsDir: root });
        expect(tl.mode).toBe("eval_arm");
        expect(tl.evalArm).toEqual({ tag: "qwen-lmstudio+bare-claude", armSpec: "qwen-lmstudio", mainLoopOnClaude: true });
        expect(tl.quality.audit.mislabelledModels).toBe(3);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("reads it from metrics.attributes too, and handles labels containing ':' and a stage", async () => {
      const sid = `${U}-e2`;
      await db.insert(schema.metrics).values({
        id: `${U}-m1`,
        metricName: "claude_code.cost.usage",
        timeUnixNano: 1n,
        sessionIdAttr: sid,
        attributesHash: `${U}-hash`,
        ingestedAt: new Date(),
        attributes: { "arth.experiment": "eval:setx:task1:qwen-ollama:qwen3-coder:30b-a3b+toolkit:2:plan" },
      });
      expect(await loadEvalLabel(db, sid)).toBe("qwen-ollama:qwen3-coder:30b-a3b+toolkit");
    });

    it("auto-experiment tags are not eval labels; ambiguous labels are not guessed", async () => {
      const sidAuto = `${U}-e3`;
      await db.insert(schema.traces).values({ traceId: `${sidAuto}-t`, sessionId: sidAuto, attributes: { "arth.experiment": "auto-baseline-main-fix-1700000000" } });
      expect(await loadEvalLabel(db, sidAuto)).toBeNull();
      const sidMulti = `${U}-e4`;
      await db.insert(schema.traces).values([
        { traceId: `${sidMulti}-t1`, sessionId: sidMulti, attributes: { "arth.experiment": tag("a") } },
        { traceId: `${sidMulti}-t2`, sessionId: sidMulti, attributes: { "arth.experiment": tag("b") } },
      ]);
      expect(await loadEvalLabel(db, sidMulti)).toBeNull();
      expect(await loadEvalLabel(db, `${U}-none`)).toBeNull();
    });
  });
});
