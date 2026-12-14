import { defineConfig } from "@playwright/test";

/**
 * E2E configuration for the static Install Hub.
 *
 * The suite drives the built site in `dist/` through `astro preview`, so the
 * build has to succeed before the tests run. Artifacts stay inside
 * node_modules so the working tree stays clean.
 */
export default defineConfig({
  testDir: "test",
  testMatch: "**/*.e2e.spec.ts",
  outputDir: "node_modules/.cache/playwright",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4321",
    headless: true,
    trace: "off",
    permissions: ["clipboard-read", "clipboard-write"],
  },
  webServer: {
    command: "pnpm exec astro preview --port 4321 --host 127.0.0.1",
    url: "http://127.0.0.1:4321",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
