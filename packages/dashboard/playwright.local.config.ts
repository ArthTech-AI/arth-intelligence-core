import { defineConfig, devices } from "@playwright/test";

/**
 * Local override config — runs the orchestrate-tab e2e suite (./e2e) against a
 * DEDICATED dashboard on port 3012 with ARTH_E2E_MOCK_SDK=1 (mocked SDK — no real
 * runs, no API key) and the dev DB. Avoids the :3000 PgGenAi conflict entirely.
 */
const PORT = 3012;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  timeout: 45_000,
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx next dev -H 127.0.0.1 --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    timeout: 120_000,
    reuseExistingServer: false,
    env: {
      ARTH_E2E_MOCK_SDK: "1",
      DATABASE_URL: process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine",
    },
  },
});
