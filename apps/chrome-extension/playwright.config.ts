import { defineConfig } from "@playwright/test";

/**
 * E2E configuration for the MV3 bundle.
 *
 * The suite runs in two modes:
 *
 * - `mocked` (the default): the Core API is mocked inside the spec, so the
 *   suite is hermetic and fast. This is the mode CI runs.
 * - `live`: the suite starts a real Core API that spends real upstream calls
 *   through local subnet stubs, and the bundle is built against that Core
 *   API. It is enabled with `SIGI_E2E_MODE=live`, which the `test:e2e:live`
 *   script sets.
 */
const mode = (process.env.SIGI_E2E_MODE ?? "mocked").toLowerCase();
const live = mode === "live";

export default defineConfig({
  testDir: "test",
  // The live specs need the Core API the suite starts, so they only run in
  // the live mode; the mocked specs only run in the default mode.
  testMatch: live ? "**/live/**/*.e2e.spec.ts" : "**/*.e2e.spec.ts",
  testIgnore: live ? [] : "**/live/**",
  // Keep run artifacts inside node_modules so the working tree stays clean.
  outputDir: "node_modules/.cache/playwright",
  // The live mode starts a Core API and builds three packages before the
  // first test runs, so it needs more room than the mocked suite.
  timeout: live ? 120_000 : 60_000,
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
