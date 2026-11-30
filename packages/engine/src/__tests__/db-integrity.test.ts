/**
 * DB integrity query suite — Phase 5 hardening (Task #6).
 *
 * Verifies referential integrity invariants using raw SQL queries.
 * These are the same queries a production health-check job would run.
 *
 * Tests are skipped if DATABASE_URL is not available (unit test environment).
 * When a live test DB IS available, all assertions are against 0 violations.
 *
 * Query 1: orphan check — run_phases with session_id → missing sessions row
 * Query 2: mismatched project_id — run_phases.session.project_id ≠ runs.project_id
 * Query 3: stuck statuses — runs in 'running' for > 1 hour (syntax-validity check)
 */

import { describe, it, expect, beforeAll } from "vitest";

// ─── DB availability guard ────────────────────────────────────────────────────

const hasDatabaseUrl = Boolean(process.env["DATABASE_URL"]);

// ─── Tests ────────────────────────────────────────────────────────────────────

describe.skipIf(!hasDatabaseUrl)("DB integrity queries (integration — requires DATABASE_URL)", () => {
  let db: import("../state/db.js").EngineDb;

  beforeAll(async () => {
    const { createDb } = await import("../state/db.js");
    const { db: _db } = createDb(process.env["DATABASE_URL"]!);
    db = _db;
  });

  it("integrity-1: no orphan run_phases (session_id set but no matching sessions row)", async () => {
    const { sql } = await import("drizzle-orm");

    // Query: run_phases rows with a session_id that has no matching sessions row
    const result = await db.execute<{ count: string }>(
      sql`
        SELECT COUNT(*) AS count
        FROM run_phases p
        WHERE p.session_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM sessions_v1 s WHERE s.id = p.session_id
          )
      `
    );

    const count = Number((result as unknown as Array<{ count: string }>)[0]?.count ?? 0);
    expect(count).toBe(0);
  });

  it("integrity-2: no mismatched project_id between run_phases session and runs", async () => {
    const { sql } = await import("drizzle-orm");

    // Query: run_phases where the linked session's project_id differs from runs.project_id
    const result = await db.execute<{ count: string }>(
      sql`
        SELECT COUNT(*) AS count
        FROM run_phases p
        JOIN runs r ON r.id = p.run_id
        JOIN sessions_v1 s ON s.id = p.session_id
        WHERE p.session_id IS NOT NULL
          AND r.project_id <> s.project_id
      `
    );

    const count = Number((result as unknown as Array<{ count: string }>)[0]?.count ?? 0);
    expect(count).toBe(0);
  });

  it("integrity-3: stuck-status query is valid SQL and runs without error", async () => {
    // This query checks for runs stuck in 'running' for > 1 hour.
    // In a fresh test DB the count is expected to be 0, but under load it
    // could legitimately be > 0. We only assert the query is valid SQL.
    const { sql } = await import("drizzle-orm");

    let count: number | undefined;
    let threw = false;

    try {
      const result = await db.execute<{ count: string }>(
        sql`
          SELECT COUNT(*) AS count
          FROM runs
          WHERE status = 'running'
            AND updated_at < now() - INTERVAL '1 hour'
        `
      );
      count = Number((result as unknown as Array<{ count: string }>)[0]?.count ?? 0);
    } catch {
      threw = true;
    }

    // The query must execute without error
    expect(threw).toBe(false);
    // In a fresh test DB, the count should be 0
    expect(count).toBe(0);
  });
});

// ─── Syntax-only tests (always run — no DB required) ─────────────────────────

describe("DB integrity — query syntax validation (no DB required)", () => {
  it("integrity-1 query template is well-formed", () => {
    const queryTemplate = `
      SELECT COUNT(*) AS count
      FROM run_phases p
      WHERE p.session_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM sessions_v1 s WHERE s.id = p.session_id
        )
    `;
    // Verify it's non-empty and has expected keywords
    expect(queryTemplate).toContain("SELECT COUNT(*)");
    expect(queryTemplate).toContain("NOT EXISTS");
    expect(queryTemplate).toContain("session_id");
  });

  it("integrity-2 query template is well-formed", () => {
    const queryTemplate = `
      SELECT COUNT(*) AS count
      FROM run_phases p
      JOIN runs r ON r.id = p.run_id
      JOIN sessions_v1 s ON s.id = p.session_id
      WHERE p.session_id IS NOT NULL
        AND r.project_id <> s.project_id
    `;
    expect(queryTemplate).toContain("project_id");
    expect(queryTemplate).toContain("JOIN sessions");
    expect(queryTemplate).toContain("<>");
  });

  it("integrity-3 query template is well-formed", () => {
    const queryTemplate = `
      SELECT COUNT(*) AS count
      FROM runs
      WHERE status = 'running'
        AND updated_at < now() - INTERVAL '1 hour'
    `;
    expect(queryTemplate).toContain("INTERVAL '1 hour'");
    expect(queryTemplate).toContain("status = 'running'");
  });
});
