/**
 * Integration tests for OTLP logs persistence (plan B8, B9, SC-25 engine half).
 * Needs an explicit DATABASE_URL (see test-db-url.ts); skipped when unset.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../../state/schema.js";
import type { EngineDb } from "../../state/db.js";
import { app } from "../../server.js";
import { getTestDbUrl, hasTestDb } from "../test-db-url.js";
import { ingestOtlpLogs, OtlpLogsShapeError } from "../../ingestion/otlp-logs.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureText = readFileSync(join(here, "..", "fixtures", "run-explorer", "otlp-logs-t0.json"), "utf8");
const migrationSql = readFileSync(join(here, "..", "..", "..", "drizzle", "0019_otel_log_events.sql"), "utf8");
const FIXTURE_ROWS = 11;

let client: postgres.Sql;
let db: EngineDb;
let sessions: string[];

function sessionsOf(text: string): string[] {
  const p = JSON.parse(text) as {
    resourceLogs: { scopeLogs: { logRecords: { attributes: { key: string; value: { stringValue?: string } }[] }[] }[] }[];
  };
  return [
    ...new Set(
      p.resourceLogs.flatMap((r) =>
        r.scopeLogs.flatMap((s) =>
          s.logRecords.flatMap((l) => l.attributes.filter((a) => a.key === "session.id").map((a) => a.value.stringValue!)),
        ),
      ),
    ),
  ];
}

async function count(): Promise<number> {
  return Number((await client`SELECT count(*)::int AS n FROM otel_log_events WHERE session_id = ANY(${sessions})`)[0]!["n"]);
}

describe.skipIf(!hasTestDb())("otel_log_events (integration)", () => {
  beforeAll(() => {
    client = postgres(getTestDbUrl());
    db = drizzle(client, { schema });
    sessions = sessionsOf(fixtureText);
  });

  afterAll(async () => {
    await client`DELETE FROM otel_log_events WHERE session_id = ANY(${sessions})`;
    await client.end();
  });

  describe("0019_otel_log_events.sql", () => {
    it("applies twice without error and matches the db:push schema (columns, nullability, indexes incl. the COALESCE dedupe index)", async () => {
      const sch = `rx_mig19_${Date.now()}`;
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
            WHERE table_schema = ${schemaName} AND table_name = 'otel_log_events' ORDER BY column_name`;
        const idx = async (schemaName: string) =>
          client<{ indexname: string; indexdef: string }[]>`
            SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = ${schemaName} AND tablename = 'otel_log_events' ORDER BY indexname`;
        const migrated = await cols(sch);
        expect(migrated.length).toBe(15);
        expect([...migrated]).toEqual([...(await cols("public"))]);
        const mIdx = await idx(sch);
        const pIdx = await idx("public");
        expect(mIdx.map((r) => r.indexname)).toEqual(pIdx.map((r) => r.indexname));
        const norm = (d: string, s: string) => d.replace(new RegExp(`${s}\\.`, "g"), "").replace(/\s+/g, "").replace(/"/g, "");
        const dedupe = (rows: { indexname: string; indexdef: string }[], s: string) =>
          norm(rows.find((r) => r.indexname === "otel_log_events_dedupe_uniq")!.indexdef, s);
        expect(dedupe(mIdx, sch)).toBe(dedupe(pIdx, "public"));
        expect(dedupe(mIdx, sch)).toContain("COALESCE(session_id,''::text)");
        expect(dedupe(mIdx, sch)).toContain("COALESCE(request_id,''::text)"); // A4: request id is part of the key
      } finally {
        await client.unsafe(`DROP SCHEMA ${sch} CASCADE`);
      }
    });
  });

  describe("ingestOtlpLogs", () => {
    it("stores the T0 fixture, and a retransmitted batch is a no-op (idempotent)", async () => {
      await client`DELETE FROM otel_log_events WHERE session_id = ANY(${sessions})`;
      const payload = JSON.parse(fixtureText) as unknown;
      const first = await ingestOtlpLogs(db, payload);
      expect(first).toEqual({ received: 14, stored: FIXTURE_ROWS, duplicates: 0, skipped: 3, rejectedFields: 0, rejected: 0 });
      expect(await count()).toBe(FIXTURE_ROWS);
      const again = await ingestOtlpLogs(db, payload);
      expect(again).toEqual({ received: 14, stored: 0, duplicates: FIXTURE_ROWS, skipped: 3, rejectedFields: 0, rejected: 0 });
      expect(await count()).toBe(FIXTURE_ROWS);
    });

    it("A4: two events with the same session, name, sequence and millisecond but different request ids BOTH store; a retransmit still dedupes", async () => {
      const sid = "00000000-0000-4000-8000-0000000000cc";
      const rec = (req: string) => ({
        timeUnixNano: "1795941000000000000",
        attributes: [
          { key: "event.name", value: { stringValue: "api_request" } },
          { key: "session.id", value: { stringValue: sid } },
          { key: "event.sequence", value: { intValue: 7 } },
          { key: "event.timestamp", value: { stringValue: "2026-11-29T08:30:00.000Z" } },
          { key: "request_id", value: { stringValue: req } },
        ],
      });
      const batch = { resourceLogs: [{ scopeLogs: [{ logRecords: [rec("req_a"), rec("req_b")] }] }] };
      try {
        const first = await ingestOtlpLogs(db, batch);
        expect(first).toMatchObject({ stored: 2, duplicates: 0 });
        const again = await ingestOtlpLogs(db, batch);
        expect(again).toMatchObject({ stored: 0, duplicates: 2 });
        expect((await client`SELECT request_id FROM otel_log_events WHERE session_id = ${sid} ORDER BY request_id`).map((r) => r["request_id"])).toEqual(["req_a", "req_b"]);
      } finally {
        await client`DELETE FROM otel_log_events WHERE session_id = ${sid}`;
      }
    });

    it("rows without session_id or event_seq still dedupe (COALESCE key, no NULLS NOT DISTINCT)", async () => {
      const rec = {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: "1795941999000000000",
                    attributes: [
                      { key: "event.name", value: { stringValue: "api_request" } },
                      { key: "request_id", value: { stringValue: "req_nulls" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };
      try {
        const a = await ingestOtlpLogs(db, rec);
        const b = await ingestOtlpLogs(db, rec);
        expect(a.stored).toBe(1);
        expect(b).toMatchObject({ stored: 0, duplicates: 1 });
      } finally {
        await client`DELETE FROM otel_log_events WHERE request_id = 'req_nulls'`;
      }
    });

    it("stored rows contain no forbidden text (checked in the database itself)", async () => {
      await ingestOtlpLogs(db, JSON.parse(fixtureText) as unknown);
      const dump = JSON.stringify(await client`SELECT * FROM otel_log_events WHERE session_id = ANY(${sessions})`);
      for (const secret of ["SECRET-PROMPT-BODY", "SECRET-PROMPT-TEXT", "SECRET-USER-ID", "SECRET-RESPONSE-BODY", "SECRET-TOOL"]) {
        expect(dump).not.toContain(secret);
      }
    });

    it("ATTACK-1: a batch with poison values stores the good rows and the sanitised bad ones (no 500, nothing lost)", async () => {
      const sid = "00000000-0000-4000-8000-0000000000bb";
      const mk = (seq: number, attrs: Record<string, string | number>) => ({
        timeUnixNano: "1795941000000000000",
        attributes: Object.entries({ "event.name": "api_request", "session.id": sid, "event.sequence": seq, ...attrs }).map(([key, v]) => ({
          key,
          value: typeof v === "string" ? { stringValue: v } : { intValue: v },
        })),
      });
      const batch = {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  mk(1, { request_id: "req_good_1", status_code: 200, duration_ms: 10 }),
                  mk(2, { status_code: 3_000_000_000, duration_ms: "99999999999999999999999", "event.timestamp": "+275760-09-13T00:00:00.000Z" }),
                  mk(3, { "session.id": "\u0000", model: "\ud800", request_id: "req_good_3" }),
                  mk(4, { model: "PROMPT:" + "x".repeat(200_000), request_id: "req_good_4" }),
                  mk(5, { request_id: "req_good_5", error: "bad \u0000 text" }),
                ],
              },
            ],
          },
        ],
      };
      try {
        const res = await app.request("/v1/logs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(batch) });
        expect(res.status).toBe(202);
        expect(await res.json()).toMatchObject({ partialSuccess: {}, received: 5, stored: 5, duplicates: 0, rejected: 0 });
        const rows = await client`SELECT event_seq, request_id, status_code, duration_ms, model, length(attributes::text) AS len FROM otel_log_events WHERE session_id = ${sid} ORDER BY event_seq`;
        expect(rows.map((r) => Number(r["event_seq"]))).toEqual([1, 2, 4, 5]); // 3 has a NUL-only session id: stored without one
        expect(rows.every((r) => Number(r["len"]) < 1000)).toBe(true);
        expect(rows.find((r) => Number(r["event_seq"]) === 2)).toMatchObject({ status_code: null, duration_ms: null });
        const capped = rows.find((r) => Number(r["event_seq"]) === 4)!;
        expect(capped["request_id"]).toBe("req_good_4");
        expect(String(capped["model"]).length).toBe(256); // a 200 KB model is capped at 256 with an ellipsis, never stored whole
        const orphan = await client`SELECT request_id, model FROM otel_log_events WHERE request_id = 'req_good_3'`;
        expect(orphan).toHaveLength(1);
        expect(orphan[0]!["model"]).toBeNull();
      } finally {
        await client`DELETE FROM otel_log_events WHERE session_id = ${sid} OR request_id = 'req_good_3'`;
      }
    });

    it("a chunk the database refuses is retried row by row: only the bad row is lost and counted; all rows failing re-throws", async () => {
      const mkRow = (n: number) => ({
        timeUnixNano: "1795941000000000000",
        attributes: [
          { key: "event.name", value: { stringValue: "api_request" } },
          { key: "request_id", value: { stringValue: `req_row_${n}` } },
          { key: "event.sequence", value: { intValue: n } },
        ],
      });
      const payload = { resourceLogs: [{ scopeLogs: [{ logRecords: [mkRow(1), mkRow(2), mkRow(3)] }] }] };
      const fake = (failFor: (rows: unknown[]) => boolean): EngineDb => {
        let id = 0;
        return {
          insert: () => ({
            values: (rows: unknown[]) => ({
              onConflictDoNothing: () => ({
                returning: async () => {
                  if (failFor(rows)) throw Object.assign(new Error("invalid input"), { code: "22P02" });
                  return rows.map(() => ({ id: ++id }));
                },
              }),
            }),
          }),
        } as unknown as EngineDb;
      };
      const bad = (rows: unknown[]) => rows.length > 1 || JSON.stringify(rows).includes("req_row_2");
      expect(await ingestOtlpLogs(fake(bad), payload)).toEqual({ received: 3, stored: 2, duplicates: 0, skipped: 0, rejectedFields: 0, rejected: 1 });
      await expect(ingestOtlpLogs(fake(() => true), payload)).rejects.toThrow("invalid input"); // not about the data: surface it
    });

    it("throws OtlpLogsShapeError for a non-logs body and writes nothing", async () => {
      const before = await count();
      await expect(ingestOtlpLogs(db, { resourceSpans: [] })).rejects.toBeInstanceOf(OtlpLogsShapeError);
      expect(await count()).toBe(before);
    });
  });

  describe("POST /v1/logs", () => {
    const post = (body: string | Uint8Array, contentType = "application/json") =>
      app.request("/v1/logs", { method: "POST", headers: { "Content-Type": contentType }, body });

    it("202 for OTLP/JSON, rows persisted; a retransmit stores nothing new", async () => {
      await client`DELETE FROM otel_log_events WHERE session_id = ANY(${sessions})`;
      expect((await post(fixtureText)).status).toBe(202);
      expect(await count()).toBe(FIXTURE_ROWS);
      expect((await post(fixtureText)).status).toBe(202);
      expect(await count()).toBe(FIXTURE_ROWS);
    });

    it("415 with a clear message for protobuf (never a silent 200/202)", async () => {
      const r = await post(new Uint8Array([0x0a, 0x00]), "application/x-protobuf");
      expect(r.status).toBe(415);
      expect(((await r.json()) as { error: string }).error).toMatch(/protobuf logs are not supported.*http\/json/);
    });

    it("400 for invalid JSON and for a body without resourceLogs", async () => {
      expect((await post("{not json")).status).toBe(400);
      expect((await post(JSON.stringify({ resourceSpans: [] }))).status).toBe(400);
      expect((await post(JSON.stringify([]))).status).toBe(400);
    });

    it("A6: any Content-Encoding other than identity is 415 with the exporter setting to change; identity is fine", async () => {
      for (const enc of ["gzip", "deflate", "br", "zstd"]) {
        const r = await app.request("/v1/logs", { method: "POST", headers: { "Content-Type": "application/json", "Content-Encoding": enc }, body: "{}" });
        expect(r.status, enc).toBe(415);
        expect(((await r.json()) as { error: string }).error).toBe(`Content-Encoding ${enc} not supported; set OTEL_EXPORTER_OTLP_COMPRESSION=none`);
      }
      const ok = await app.request("/v1/logs", { method: "POST", headers: { "Content-Type": "application/json", "Content-Encoding": "identity" }, body: JSON.stringify({ resourceLogs: [] }) });
      expect(ok.status).toBe(202);
    });

    it("A6: application/protobuf (not just application/x-protobuf) is the clear 415 too", async () => {
      const r = await post(new Uint8Array([0x0a, 0x00]), "application/protobuf");
      expect(r.status).toBe(415);
      expect(((await r.json()) as { error: string }).error).toContain("protobuf logs are not supported");
    });

    it("A7: a non-JSON Content-Type is 415 and a request with an Origin header is 403 (browsers send Origin; exporters do not)", async () => {
      for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""]) {
        const r = await app.request("/v1/logs", { method: "POST", headers: ct === "" ? {} : { "Content-Type": ct }, body: JSON.stringify({ resourceLogs: [] }) });
        expect(r.status, `content-type ${JSON.stringify(ct)}`).toBe(415);
      }
      const origin = await app.request("/v1/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
        body: JSON.stringify({ resourceLogs: [] }),
      });
      expect(origin.status).toBe(403);
      expect(await count()).toBe(FIXTURE_ROWS); // the refused requests wrote nothing
    });

    it("A1: the 202 body carries the counts {received, stored, duplicates, skipped, rejected}", async () => {
      await client`DELETE FROM otel_log_events WHERE session_id = ANY(${sessions})`;
      const res = await post(fixtureText);
      expect(await res.json()).toEqual({
        partialSuccess: {},
        received: 14,
        stored: FIXTURE_ROWS,
        duplicates: 0,
        skipped: 3,
        rejectedFields: 0,
        rejected: 0,
      });
    });

    it("413 above the 10 MB OTLP body cap", async () => {
      const r = await post(new Uint8Array(11 * 1024 * 1024));
      expect(r.status).toBe(413);
    });
  });
});
