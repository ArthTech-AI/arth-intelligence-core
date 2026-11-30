/**
 * Canonical test-DB URL resolution — INCIDENT GUARD (2026-07-05).
 *
 * History: test helpers used to fall back to the DEV database
 * (postgres://arth:arth@localhost:5433/arth_engine) when DATABASE_URL was
 * unset. Destructive test setup (cleanAllTables, per-suite deletes) then
 * wiped real dev data — runs, run_phases, cloud_findings, most sessions_v1 —
 * when a shell ran engine tests without the env var.
 *
 * Rules enforced here:
 *  1. No implicit fallback. DATABASE_URL must be set explicitly; suites gate
 *     themselves via `hasTestDb()` (skip when unset) — same behavior CI relies
 *     on, where the workflow always injects DATABASE_URL.
 *  2. Destructive helpers refuse to run against a database named
 *     `arth_engine` (the dev DB) unless ARTH_ALLOW_DEV_DB_TESTS=1 is set
 *     deliberately.
 */

export function hasTestDb(): boolean {
  return Boolean(process.env["DATABASE_URL"]);
}

export function getTestDbUrl(): string {
  const url = process.env["DATABASE_URL"];
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Engine DB tests require an explicit test database " +
        "(e.g. postgres://arth:arth@localhost:5433/arth_test). Refusing to fall back to the dev DB.",
    );
  }
  assertNotDevDb(url);
  return url;
}

export function assertNotDevDb(url: string): void {
  if (process.env["ARTH_ALLOW_DEV_DB_TESTS"] === "1") return;
  let dbName = "";
  try {
    dbName = new URL(url).pathname.replace(/^\//, "");
  } catch {
    return; // unparseable URL — let the driver produce the real error
  }
  if (dbName === "arth_engine") {
    throw new Error(
      `Refusing to run tests against the DEV database "${dbName}" ` +
        "(destructive test setup would wipe dev data — see 2026-07-05 incident). " +
        "Point DATABASE_URL at a dedicated test DB (e.g. arth_test), " +
        "or set ARTH_ALLOW_DEV_DB_TESTS=1 if you really mean it.",
    );
  }
}
