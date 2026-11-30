/**
 * cost-report-rollup.test.ts
 *
 * Integration tests for the cost governance report rollup queries.
 * Requires a live PostgreSQL on localhost:5433 (docker compose up -d from arth/).
 *
 * Gated on DATABASE_URL — skipped when not set.
 *
 * Coverage:
 *   - buildCostReport: grand total, owner breakdown, model breakdown
 *   - JSON shape: all required keys present
 *   - Owner + tier breakdown correctness from seeded turn_cost_facts rows
 *   - Graceful behavior when model-policy.yml is absent (policyLoaded = false)
 *   - Graceful behavior when no rows match the scope (all zeros, no crash)
 *   - Project-scoped filtering: only rows for the specified projectId counted
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createDb, closeDb } from "@arth/engine";
import type { EngineDb } from "@arth/engine";
import { sql } from "drizzle-orm";
import { buildCostReport } from "../commands/cost-report.js";

const TEST_URL =
  process.env["DATABASE_URL"] ?? "postgres://arth:arth@localhost:5433/arth_engine";

const hasDatabaseUrl = Boolean(process.env["DATABASE_URL"]);

// ─── Seed helpers ─────────────────────────────────────────────────────────────

const RUN = `crr-${Date.now()}`;
const SESSION_A = `sess-a-${RUN}`;
const SESSION_B = `sess-b-${RUN}`;
const PROJECT_A = `/projects/alpha-${RUN}`;
const PROJECT_B = `/projects/beta-${RUN}`;
const TRACE_A = `tr-a-${RUN}`;
const TRACE_B = `tr-b-${RUN}`;

async function insertFact(
  db: EngineDb,
  opts: {
    spanId: string;
    traceId: string;
    sessionId: string;
    projectId: string;
    ownerBucket: string;
    modelTier: string | null;
    costUsd: number;
  },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO turn_cost_facts
      (span_id, trace_id, session_id, project_id, owner_bucket, model_tier, cost_usd,
       classified_at, created_at)
    VALUES
      (${opts.spanId}, ${opts.traceId}, ${opts.sessionId}, ${opts.projectId},
       ${opts.ownerBucket}, ${opts.modelTier}, ${opts.costUsd},
       NOW(), NOW())
    ON CONFLICT (span_id) DO NOTHING
  `);
}

async function cleanup(db: EngineDb): Promise<void> {
  await db.execute(
    sql`DELETE FROM turn_cost_facts WHERE session_id IN (${SESSION_A}, ${SESSION_B})`,
  );
  await db.execute(
    sql`DELETE FROM traces WHERE trace_id IN (${TRACE_A}, ${TRACE_B})`,
  );
}

// ─── Test suite ───────────────────────────────────────────────────────────────

describe.skipIf(!hasDatabaseUrl)(
  "buildCostReport — rollup correctness (real DB)",
  () => {
    let db: EngineDb;
    let pgClient: Awaited<ReturnType<typeof createDb>>["client"];

    beforeAll(async () => {
      const conn = createDb(TEST_URL);
      db = conn.db;
      pgClient = conn.client;

      // Insert anchor traces (turn_cost_facts.trace_id FK → traces)
      await db.execute(sql`
        INSERT INTO traces (trace_id, session_id, project_id, tool)
        VALUES (${TRACE_A}, ${SESSION_A}, ${PROJECT_A}, 'claude-code'),
               (${TRACE_B}, ${SESSION_B}, ${PROJECT_B}, 'claude-code')
        ON CONFLICT (trace_id) DO NOTHING
      `);

      // PROJECT_A: TK@opus $0.10, CC@sonnet $0.05, ?@null $0.03
      await insertFact(db, {
        spanId: `sp-tk-opus-${RUN}`,
        traceId: TRACE_A,
        sessionId: SESSION_A,
        projectId: PROJECT_A,
        ownerBucket: "TK",
        modelTier: "opus",
        costUsd: 0.10,
      });
      await insertFact(db, {
        spanId: `sp-cc-sonnet-${RUN}`,
        traceId: TRACE_A,
        sessionId: SESSION_A,
        projectId: PROJECT_A,
        ownerBucket: "CC",
        modelTier: "sonnet",
        costUsd: 0.05,
      });
      await insertFact(db, {
        spanId: `sp-q-null-${RUN}`,
        traceId: TRACE_A,
        sessionId: SESSION_A,
        projectId: PROJECT_A,
        ownerBucket: "?",
        modelTier: null,
        costUsd: 0.03,
      });

      // PROJECT_B: 3P@haiku $0.02
      await insertFact(db, {
        spanId: `sp-3p-haiku-${RUN}`,
        traceId: TRACE_B,
        sessionId: SESSION_B,
        projectId: PROJECT_B,
        ownerBucket: "3P",
        modelTier: "haiku",
        costUsd: 0.02,
      });
    });

    afterAll(async () => {
      await cleanup(db);
      await closeDb(pgClient);
    });

    // ─── Grand total ─────────────────────────────────────────────────────────

    it("totalCostUsd sums all facts in scope (project A)", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      // 0.10 + 0.05 + 0.03 = 0.18
      expect(report.totalCostUsd).toBeCloseTo(0.18, 5);
      expect(report.totalTurns).toBe(3);
    });

    it("returns zeros when no facts exist for the scope", async () => {
      const report = await buildCostReport(db, `/nonexistent-project-${RUN}`);
      expect(report.totalCostUsd).toBe(0);
      expect(report.totalTurns).toBe(0);
      expect(report.ownerBreakdown).toHaveLength(0);
      expect(report.modelBreakdown).toHaveLength(0);
    });

    // ─── Owner breakdown ─────────────────────────────────────────────────────

    it("ownerBreakdown has correct buckets and costs for project A", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      const byBucket = Object.fromEntries(
        report.ownerBreakdown.map((r) => [r.ownerBucket, r]),
      );

      expect(byBucket["TK"]).toBeDefined();
      expect(byBucket["TK"]!.costUsd).toBeCloseTo(0.10, 5);
      expect(byBucket["TK"]!.turns).toBe(1);

      expect(byBucket["CC"]).toBeDefined();
      expect(byBucket["CC"]!.costUsd).toBeCloseTo(0.05, 5);

      expect(byBucket["?"]).toBeDefined();
      expect(byBucket["?"]!.costUsd).toBeCloseTo(0.03, 5);

      // PROJECT_B's 3P row must NOT appear
      expect(byBucket["3P"]).toBeUndefined();
    });

    it("ownerBreakdown respects display order (TK before CC before ?)", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      const buckets = report.ownerBreakdown.map((r) => r.ownerBucket);
      expect(buckets.indexOf("TK")).toBeLessThan(buckets.indexOf("CC"));
      expect(buckets.indexOf("CC")).toBeLessThan(buckets.indexOf("?"));
    });

    // ─── Model breakdown ─────────────────────────────────────────────────────

    it("modelBreakdown has correct tiers and costs for project A", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      const byTier = Object.fromEntries(
        report.modelBreakdown.map((r) => [r.modelTier ?? "(unset)", r]),
      );

      expect(byTier["opus"]).toBeDefined();
      expect(byTier["opus"]!.costUsd).toBeCloseTo(0.10, 5);

      expect(byTier["sonnet"]).toBeDefined();
      expect(byTier["sonnet"]!.costUsd).toBeCloseTo(0.05, 5);

      expect(byTier["(unset)"]).toBeDefined();
      expect(byTier["(unset)"]!.costUsd).toBeCloseTo(0.03, 5);

      // haiku belongs to PROJECT_B only
      expect(byTier["haiku"]).toBeUndefined();
    });

    it("modelBreakdown order: opus before sonnet", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      const tiers = report.modelBreakdown
        .map((r) => r.modelTier)
        .filter((t): t is string => t !== null);
      const opusIdx = tiers.indexOf("opus");
      const sonnetIdx = tiers.indexOf("sonnet");
      if (opusIdx !== -1 && sonnetIdx !== -1) {
        expect(opusIdx).toBeLessThan(sonnetIdx);
      }
    });

    // ─── JSON shape ──────────────────────────────────────────────────────────

    it("report has all required top-level keys", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      const json = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
      const required = [
        "projectId",
        "totalCostUsd",
        "totalTurns",
        "ownerBreakdown",
        "modelBreakdown",
        "policyLoaded",
        "policyPath",
        "policyVsActual",
      ];
      for (const key of required) {
        expect(json).toHaveProperty(key);
      }
    });

    it("ownerBreakdown rows have ownerBucket, costUsd, turns", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      for (const row of report.ownerBreakdown) {
        expect(typeof row.ownerBucket).toBe("string");
        expect(typeof row.costUsd).toBe("number");
        expect(typeof row.turns).toBe("number");
      }
    });

    it("modelBreakdown rows have modelTier, costUsd, turns", async () => {
      const report = await buildCostReport(db, PROJECT_A);
      for (const row of report.modelBreakdown) {
        expect(row.modelTier === null || typeof row.modelTier === "string").toBe(true);
        expect(typeof row.costUsd).toBe("number");
        expect(typeof row.turns).toBe("number");
      }
    });

    // ─── Project filter isolation ─────────────────────────────────────────────

    it("project B facts only visible when project B is in scope", async () => {
      const reportB = await buildCostReport(db, PROJECT_B);
      expect(reportB.totalTurns).toBe(1);
      expect(reportB.totalCostUsd).toBeCloseTo(0.02, 5);
      const byBucket = Object.fromEntries(
        reportB.ownerBreakdown.map((r) => [r.ownerBucket, r]),
      );
      expect(byBucket["3P"]).toBeDefined();
      expect(byBucket["TK"]).toBeUndefined();
    });

    // ─── Policy loading ───────────────────────────────────────────────────────

    it("policyLoaded = false when policy file is absent", async () => {
      const report = await buildCostReport(
        db,
        PROJECT_A,
        "/nonexistent/model-policy.yml",
      );
      expect(report.policyLoaded).toBe(false);
      expect(report.policyPath).toBeNull();
      expect(report.policyVsActual).toHaveLength(0);
    });

    it("policyVsActual rows have required shape when policy is loaded", async () => {
      const policyPath = `${process.env["HOME"]}/.claude-agents/model-policy.yml`;
      const report = await buildCostReport(db, PROJECT_A, policyPath);
      expect(typeof report.policyLoaded).toBe("boolean");
      if (report.policyLoaded) {
        expect(report.policyVsActual.length).toBeGreaterThan(0);
        for (const row of report.policyVsActual) {
          expect(typeof row.agentKey).toBe("string");
          expect(typeof row.policyModel).toBe("string");
          expect(typeof row.actualCostUsd).toBe("number");
          expect(typeof row.actualTurns).toBe("number");
        }
      }
    });
  },
);
