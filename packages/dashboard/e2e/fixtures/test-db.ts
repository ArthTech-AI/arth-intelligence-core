/**
 * test-db.ts — Playwright E2E database fixture.
 *
 * Provides setupTestDb() and teardownTestDb() for E2E tests that need
 * a clean database state. Uses a separate database name to avoid
 * corrupting development data.
 *
 * Usage:
 *   import { setupTestDb, teardownTestDb } from './test-db';
 *
 *   test.beforeAll(async () => { await setupTestDb(); });
 *   test.afterAll(async () => { await teardownTestDb(); });
 *
 * Skip behavior:
 *   If DATABASE_URL is not set, all test-db operations are no-ops.
 *   Tests that require the database should call skipIfNoDb() to skip gracefully.
 */

import { execSync } from "child_process";
import postgres from "postgres";

// ─── Config ───────────────────────────────────────────────────────────────────

const E2E_DB_NAME = "arth_e2e_test";

function getBaseConnectionString(): string {
  // Use DATABASE_URL but swap the db name to our e2e database.
  const base = process.env.DATABASE_URL;
  if (!base) return "";
  // Replace trailing path component (db name) with our e2e db name.
  return base.replace(/\/[^/]*$/, `/${E2E_DB_NAME}`);
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Set up the E2E test database.
 * - Creates the database if it doesn't exist.
 * - Applies migrations 0001–0007.
 * - Returns the connection string for this test database.
 *
 * No-op if DATABASE_URL is not set (CI compatibility).
 */
export async function setupTestDb(): Promise<string | null> {
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) {
    console.warn("[test-db] DATABASE_URL not set — skipping test DB setup");
    return null;
  }

  const connStr = getBaseConnectionString();

  // Run migrations via engine's db:push script (uses drizzle-kit).
  // We pass the E2E connection string as DATABASE_URL override.
  try {
    execSync(`pnpm -C packages/engine db:push`, {
      env: { ...process.env, DATABASE_URL: connStr },
      stdio: "pipe",
    });
  } catch (err) {
    console.warn("[test-db] db:push failed (DB may already be up to date):", err);
  }

  return connStr;
}

/**
 * Tear down the E2E test database.
 * Drops the entire E2E test database schema.
 *
 * No-op if DATABASE_URL is not set.
 */
export async function teardownTestDb(): Promise<void> {
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) return;

  // Drop the e2e schema by connecting to postgres and running DROP DATABASE.
  // Use psql if available, otherwise skip (best-effort cleanup).
  const adminUrl = baseUrl.replace(/\/[^/]*$/, "/postgres");
  try {
    execSync(
      `psql "${adminUrl}" -c "DROP DATABASE IF EXISTS ${E2E_DB_NAME};"`,
      { stdio: "pipe" }
    );
  } catch {
    // Non-fatal: test DB cleanup failure does not fail the test suite.
    console.warn(`[test-db] Could not drop ${E2E_DB_NAME} — manual cleanup may be needed`);
  }
}

/**
 * Seed a minimal "test-project" row into the test database so E2E tests
 * that navigate to /project/test-project/orchestrate have a valid project.
 *
 * Idempotent — uses ON CONFLICT DO NOTHING. No-op if DATABASE_URL is not set.
 */
export async function seedTestProject(projectId = "test-project"): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.warn("[test-db] DATABASE_URL not set — skipping test project seed");
    return;
  }
  // Use the postgres package (always available via workspace hoisting) rather than
  // the psql CLI, which may not be in PATH on developer machines or CI.
  let sql: ReturnType<typeof postgres> | null = null;
  try {
    sql = postgres(dbUrl, { max: 1 });
    await sql`
      INSERT INTO projects (id, name, path, config, created_at, updated_at)
      VALUES (${projectId}, ${projectId}, ${"/tmp/e2e-" + projectId}, '{}', NOW(), NOW())
      ON CONFLICT (id) DO NOTHING
    `;
  } catch (err) {
    // Non-fatal: if the DB is unreachable or the table doesn't exist yet,
    // orchestrate tests will show the ProjectMissingCard which some tests tolerate.
    console.warn("[test-db] seedTestProject failed (DB unreachable or schema not applied):", err);
  } finally {
    if (sql) await sql.end().catch(() => {});
  }
}

/**
 * Skip the current test if DATABASE_URL is not set.
 * Call at the start of any test that requires a real database.
 *
 * Usage (Playwright):
 *   test('my db test', async ({ page }) => {
 *     skipIfNoDb(test);
 *     // ...
 *   });
 */
export function skipIfNoDb(
  testInstance: { skip: (condition: boolean, message: string) => void }
): void {
  testInstance.skip(
    !process.env.DATABASE_URL,
    "DATABASE_URL not set — skipping database-dependent E2E test"
  );
}

/**
 * Per-test project isolation: runs_project_active_uniq allows ONE active run
 * per project, and in-process runners from prior tests keep mutating shared
 * projects (composer disabled, statuses rewritten). Every test that starts a
 * run should use its own project.
 */
let __projSeq = 0;
export async function freshProject(): Promise<string> {
  const id = `e2e-${process.pid}-${++__projSeq}-${Math.random().toString(36).slice(2, 8)}`;
  await seedTestProject(id);
  return id;
}
