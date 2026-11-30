import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright configuration for the Arth dashboard.
 * Run: pnpm exec playwright test
 *
 * Two test directories:
 *   ./tests/e2e  — existing session/trace E2E tests (require live engine)
 *   ./e2e        — orchestrate-tab E2E tests (use ARTH_E2E_MOCK_SDK=1)
 *
 * For orchestrate-tab tests:
 *   ARTH_E2E_MOCK_SDK=1 pnpm -C packages/dashboard test:e2e
 *
 * In CI, the webServer block auto-starts the dashboard (only when CI=true).
 * Locally, run `pnpm dev` in a separate terminal before running tests.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: "list",
  timeout: 30_000,
  use: {
    baseURL: process.env.BASE_URL ?? "http://localhost:3000",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  // webServer: auto-start the dashboard in CI; locally, start manually.
  // reuseExistingServer=true for local dev (avoids port conflict when already running).
  webServer: process.env.CI
    ? {
        command: "pnpm dev",
        url: "http://127.0.0.1:3000",
        timeout: 60_000,
        reuseExistingServer: false,
        env: {
          ARTH_E2E_MOCK_SDK: "1",
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "mock-e2e-key-do-not-use",
          ARTH_ORCHESTRATE_ENABLED: "1",
          DATABASE_URL: process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_test",
        },
      }
    : {
        command: "pnpm dev",
        url: "http://127.0.0.1:3000",
        timeout: 60_000,
        reuseExistingServer: true,
        env: {
          ARTH_E2E_MOCK_SDK: "1",
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "mock-e2e-key-do-not-use",
          ARTH_ORCHESTRATE_ENABLED: "1",
          DATABASE_URL: process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_test",
        },
      },
});
