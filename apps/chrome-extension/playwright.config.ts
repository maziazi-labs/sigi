import { defineConfig } from "@playwright/test";

/**
 * E2E configuration for the MV3 bundle.
 *
 * The suite drives the built extension in `dist/`, so the bundle has to exist
 * before the tests run — `webServer` is not used here because the Core API is
 * mocked inside the spec itself.
 */
export default defineConfig({
  testDir: "test",
  testMatch: "**/*.e2e.spec.ts",
  // Keep run artifacts inside node_modules so the working tree stays clean.
  outputDir: "node_modules/.cache/playwright",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    // Extensions need a persistent context and the full Chromium build, not
    // the headless shell.
    channel: "chromium",
    headless: true,
    trace: "off",
  },
});
