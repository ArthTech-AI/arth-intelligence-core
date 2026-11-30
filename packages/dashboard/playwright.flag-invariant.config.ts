import { defineConfig, devices } from "@playwright/test";

/**
 * playwright.flag-invariant.config.ts
 *
 * Dedicated Playwright config for the FLAG-INVARIANT regression suite.
 *
 * Hard rule: with ARTH_ORCHESTRATE_ENABLED unset/false, the dashboard MUST
 * render the legacy surface with ZERO orchestrate/cloud/knowledge leakage.
 *
 * Two Playwright projects:
 *   flag-off  — ARTH_ORCHESTRATE_ENABLED unset; webServer on port 3016
 *   flag-on   — ARTH_ORCHESTRATE_ENABLED=1;  webServer on port 3017
 *
 * Run:
 *   pnpm -C packages/dashboard test:e2e:invariant
 *
 * Locally: requires the arth dev DB (postgres://arth:arth@localhost:5433/arth_engine)
 * or pass DATABASE_URL explicitly.
 *
 * CI: postgres service is started by e2e.yml; DATABASE_URL is injected via the
 * workflow step env block and propagated to each webServer via the `env` fields below.
 */

const FLAG_OFF_PORT = 3016;
const FLAG_ON_PORT = 3017;

// DATABASE_URL: fall back to local dev DB if not set (e.g. running locally).
const DB_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

export default defineConfig({
  // Only run the flag-invariant spec — this config must not accidentally pick
  // up any other spec files from the shared ./e2e directory.
  testDir: "./e2e",
  testMatch: "**/flag-invariant.spec.ts",

  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: "list",
  timeout: 30_000,

  use: {
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },

  projects: [
    {
      // Flag-off: ARTH_ORCHESTRATE_ENABLED is intentionally unset.
      // Asserts: legacy Hub, no "New Run", no Runs/Knowledge nav,
      //   /runs + /runs/new + /cloud/new → 404, /knowledge → experimental message.
      name: "flag-off",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${FLAG_OFF_PORT}`,
      },
    },
    {
      // Flag-on: ARTH_ORCHESTRATE_ENABLED=1.
      // Asserts: "New Run" present, /runs 200, /knowledge 200.
      // Proves the suite discriminates (flag-off failures = real regression).
      name: "flag-on",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${FLAG_ON_PORT}`,
      },
    },
  ],

  // Playwright >= 1.22 supports an array of webServer entries.
  // Each entry starts an independent Next.js dev process on its own port
  // with its own env — the only difference is ARTH_ORCHESTRATE_ENABLED.
  webServer: [
    {
      // Flag-off: ARTH_ORCHESTRATE_ENABLED intentionally absent.
      command: `npx next dev -H 127.0.0.1 --port ${FLAG_OFF_PORT}`,
      url: `http://127.0.0.1:${FLAG_OFF_PORT}`,
      timeout: 90_000,
      // In CI: always spin up a fresh server.
      // Locally: reuse if already running (avoids port conflicts on re-runs).
      reuseExistingServer: !process.env.CI,
      env: {
        DATABASE_URL: DB_URL,
        ARTH_E2E_MOCK_SDK: "1",
        // Explicit empty string (not omitted): a developer .env.local with
        // ARTH_ORCHESTRATE_ENABLED=1 would otherwise leak into the flag-off
        // server via Next's dotenv loading and fail the whole suite locally.
        // isTrue("") === false, and process-env wins over .env files in Next.
        ARTH_ORCHESTRATE_ENABLED: "",
        ARTH_CLOUD_RUNS_ENABLED: "",
      },
    },
    {
      // Flag-on: ARTH_ORCHESTRATE_ENABLED=1.
      command: `npx next dev -H 127.0.0.1 --port ${FLAG_ON_PORT}`,
      url: `http://127.0.0.1:${FLAG_ON_PORT}`,
      timeout: 90_000,
      reuseExistingServer: !process.env.CI,
      env: {
        DATABASE_URL: DB_URL,
        ARTH_E2E_MOCK_SDK: "1",
        ARTH_ORCHESTRATE_ENABLED: "1",
      },
    },
  ],
});
