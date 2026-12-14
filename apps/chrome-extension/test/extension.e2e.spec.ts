import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { build } from "vite";
import type { VerdictCard } from "@sigi/shared-types";

const EXTENSION_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = dirname(dirname(EXTENSION_ROOT));
const DIST_DIR = join(EXTENSION_ROOT, "dist");
const CORE_API_URL = "**/v1/verify";

/** A verdict card with all five subnet signals filled in. */
const VERDICT_CARD: VerdictCard = {
  schema_version: "2.1.0",
  request_id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  content_hash: null,
  cached: false,
  private_mode_used: false,
  verdict: {
    status: "SUSPICIOUS",
    trust_score: 38,
    confidence: 0.8,
    overrides_triggered: ["RECYCLED_MEDIA_CONTEXT"],
    headline: "Claim reuses an older viral context",
    reasons: [
      "The image matches a 2024 protest clip.",
      "Earliest mention predates the quoted event.",
      "Two of five subnets timed out.",
    ],
  },
  sources: [
    {
      title: "Original post",
      url: "https://example.com/original",
      platform: "web",
      snippet: "The image was first posted here.",
    },
    {
      title: "Discussion thread",
      url: "https://x.com/example/status/1",
      platform: "x",
      snippet: "Users flagged the recycled context.",
    },
  ],
  signals: [
    {
      subnet: "SN34_BITMIND",
      status: "ok",
      risk_score: 0.1,
      latency_ms: 900,
      cost_usd: 0.002,
      summary: "No manipulation artefacts detected.",
    },
    {
      subnet: "SN22_DESEARCH",
      status: "ok",
      risk_score: 0.8,
      latency_ms: 1200,
      cost_usd: 0.001,
      summary: "Evidence points to an older source.",
    },
    {
      subnet: "SN23_TRISHOOL",
      status: "fallback",
      risk_score: 0.7,
      latency_ms: 300,
      cost_usd: 0,
      summary: "Local rule engine flagged a seed phrase.",
    },
    {
      subnet: "SN4_TARGON",
      status: "skipped",
      risk_score: null,
      latency_ms: 0,
      cost_usd: 0,
      summary: "Not part of the standard path.",
    },
    {
      subnet: "SN64_CHUTES",
      status: "ok",
      risk_score: 0.8,
      latency_ms: 700,
      cost_usd: 0.0005,
      summary: "Evidence risk evaluated.",
    },
  ],
  telemetry: { total_latency_ms: 3100, estimated_cost_usd: 0.0035 },
};

const UNVERIFIED_CARD: VerdictCard = {
  ...VERDICT_CARD,
  cached: false,
  private_mode_used: false,
  verdict: {
    status: "UNVERIFIED",
    trust_score: null,
    confidence: 0,
    overrides_triggered: ["PRIMARY_SUBNET_UNAVAILABLE"],
    headline: "Primary subnet was unavailable",
    reasons: ["Desearch timed out, so no verdict could be produced."],
  },
};

interface MockState {
  status: number;
  body: unknown;
  requests: Array<Record<string, unknown>>;
}

/** Builds the MV3 bundle so the tests load the same artifact that ships. */
function buildExtension(): void {
  execFileSync("pnpm", ["--filter", "@sigi/shared-types", "build"], {
    cwd: EXTENSION_ROOT,
    stdio: "pipe",
  });
  execFileSync("pnpm", ["--filter", "@sigi/chrome-extension", "build"], {
    cwd: EXTENSION_ROOT,
    stdio: "pipe",
  });
}

/** Reads the entry names out of a ZIP central directory. */
function listZipEntries(zipPath: string): string[] {
  const buffer = readFileSync(zipPath);
  const endSignature = 0x06054b50;
  let endOffset = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === endSignature) {
      endOffset = i;
      break;
    }
  }
  if (endOffset < 0) throw new Error("not a zip archive");

  const entryCount = buffer.readUInt16LE(endOffset + 10);
  let offset = buffer.readUInt32LE(endOffset + 16);
  const names: string[] = [];

  for (let index = 0; index < entryCount; index += 1) {
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    names.push(buffer.toString("utf8", offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
  }

  return names;
}

test.describe("Sigi Chrome Extension (MV3)", () => {
  let context: BrowserContext;
  let panel: Page;
  let mock: MockState;
  let userDataDir: string;

  test.beforeAll(() => {
    buildExtension();
  });

  test.afterEach(async () => {
    await context?.close();
    rmSync(userDataDir, { recursive: true, force: true });
  });

  test.beforeEach(async () => {
    mock = { status: 200, body: VERDICT_CARD, requests: [] };

    // A fresh profile per test: Chromium refuses to share a profile directory
    // with another instance, and each test needs a clean storage state.
    userDataDir = mkdtempSync(join(tmpdir(), "sigi-mv3-"));

    context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      headless: true,
      args: [
        `--disable-extensions-except=${DIST_DIR}`,
        `--load-extension=${DIST_DIR}`,
      ],
    });

    await context.route(CORE_API_URL, async (route) => {
      const request = route.request();
      mock.requests.push(
        JSON.parse(request.postData() ?? "{}") as Record<string, unknown>
      );
      await route.fulfill({
        status: mock.status,
        contentType: "application/json",
        body: JSON.stringify(mock.body),
      });
    });

    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const extensionId = new URL(worker.url()).host;

    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await panel.waitForSelector(".app__title");
  });

  test("renders the full verdict card against a mocked Core API", async () => {
    await panel.fill("textarea", "a claim worth checking");
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();

    await expect(panel.locator(".badge")).toHaveText("SUSPICIOUS");
    await expect(panel.locator(".score__value")).toHaveText("38/100");
    await expect(panel.locator(".reasons li")).toHaveCount(3);
    await expect(panel.locator(".sources .source")).toHaveCount(2);
    await expect(panel.locator(".signals tbody tr")).toHaveCount(5);

    // Sources are rendered as plain anchors restricted to http(s).
    const hrefs = await panel.locator(".sources .source a").evaluateAll((links) =>
      links.map((link) => link.getAttribute("href"))
    );
    expect(hrefs).toEqual([
      "https://example.com/original",
      "https://x.com/example/status/1",
    ]);

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]).toMatchObject({
      surface: "chrome_extension",
      content_type: "text",
    });
  });

  test("submits a link as content_type url and renders the verdict card", async () => {
    await panel.getByRole("button", { name: "Link" }).click();
    await panel.locator('input[type="url"]').fill("https://news.example.com/article");
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();

    await expect(panel.locator(".verdict")).toBeVisible();
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]).toMatchObject({
      surface: "chrome_extension",
      content_type: "url",
      payload: { url: "https://news.example.com/article" },
    });
  });

  test("Mode Privat TEE restricts input to text and leaves no storage trace", async () => {
    const teeToggle = panel.locator(".tee input[type=checkbox]");
    await teeToggle.check();

    // Image and link submission are disabled while private mode is on.
    await expect(panel.getByRole("button", { name: "Link" })).toBeDisabled();
    await expect(panel.getByRole("button", { name: "Image URL" })).toBeDisabled();
    await expect(panel.locator(".tee__badges .tag").first()).toHaveText(
      "zero-cache"
    );

    const secret = "confidential transcript that must not be persisted";
    await panel.fill("textarea", secret);
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();
    await expect(panel.locator(".verdict")).toBeVisible();

    expect(mock.requests[0]).toMatchObject({
      content_type: "text",
      options: { private_mode_tee: true },
    });

    // Neither storage area may hold the TEE payload or the verdict.
    const stored = await panel.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      session: await chrome.storage.session.get(null),
    }));
    expect(JSON.stringify(stored.local)).not.toContain(secret);
    expect(JSON.stringify(stored.session)).not.toContain(secret);
    expect(JSON.stringify(stored.session)).not.toContain("reasons");
  });

  test("fails closed on 503 PRIVATE_TEE_UNAVAILABLE without falling back", async () => {
    mock.status = 503;
    mock.body = {
      error: {
        code: "PRIVATE_TEE_UNAVAILABLE",
        message: "Targon SN4 is unreachable.",
        retry_after_seconds: 60,
      },
    };

    await panel.locator(".tee input[type=checkbox]").check();
    await panel.fill("textarea", "a sensitive claim");
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();

    await expect(panel.locator(".error__code")).toHaveText(
      "PRIVATE_TEE_UNAVAILABLE"
    );
    await expect(panel.locator(".error__notice")).toContainText("Fail-closed");
    // The only way out is an explicit click, never an automatic retry.
    await expect(
      panel.getByRole("button", { name: "Verify without Private Mode" })
    ).toBeVisible();
    expect(mock.requests).toHaveLength(1);
  });

  test("persists a BYOK key in chrome.storage.local", async () => {
    await panel.locator(".settings summary").click();
    await panel.fill('input[type="password"]', "byok-secret-key");
    await panel.getByRole("button", { name: "Save key" }).click();

    const stored = await panel.evaluate(async () =>
      chrome.storage.local.get(null)
    );
    expect(stored["sigi_byok_api_key"]).toBe("byok-secret-key");
  });

  test("renders quota, SSRF and UNVERIFIED error states", async () => {
    mock.status = 429;
    mock.body = {
      error: {
        code: "QUOTA_EXCEEDED",
        message: "Hourly quota reached.",
        retry_after_seconds: 42,
      },
    };
    await panel.fill("textarea", "a claim worth checking");
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();
    await expect(panel.locator(".error__code")).toHaveText("QUOTA_EXCEEDED");
    await expect(panel.locator(".error__header")).toContainText("42s");

    mock.status = 403;
    mock.body = {
      error: {
        code: "SSRF_BLOCKED",
        message: "Target resolves to a private address.",
      },
    };
    await panel.getByRole("button", { name: "Retry" }).click();
    await expect(panel.locator(".error__code")).toHaveText("SSRF_BLOCKED");

    mock.status = 200;
    mock.body = UNVERIFIED_CARD;
    await panel.getByRole("button", { name: "Retry" }).click();
    await expect(panel.locator(".badge")).toHaveText("UNVERIFIED");
    await expect(panel.locator(".score__value")).toHaveText("—");
  });

  test("answers the private-mode query for its own tab only", async () => {
    // The service worker asks the panel before it stages a context-menu
    // payload. The panel may only answer for the tab it serves.
    await panel.bringToFront();

    const scope = await panel.evaluate(async () => {
      const current = await chrome.windows.getCurrent();
      const tabs = await chrome.tabs.query({
        active: true,
        windowId: current?.id,
      });
      return { windowId: current?.id ?? -1, tabId: tabs[0]?.id ?? -1 };
    });

    const worker = context.serviceWorkers()[0];

    // The question has to come from the service worker, and the answer is
    // collected there: an extension page never receives the messages it sends
    // itself.
    const ask = async (targetTabId: number) =>
      worker.evaluate(
        async ({ windowId, tabId }) => {
          const seen: unknown[] = [];
          const listener = (message: unknown) => seen.push(message);
          chrome.runtime.onMessage.addListener(listener);

          await chrome.runtime.sendMessage({
            type: "sigi:private-mode-query",
            requestId: `e2e-${tabId}`,
            tabId,
            windowId,
          });

          await new Promise((resolve) => setTimeout(resolve, 1_000));
          chrome.runtime.onMessage.removeListener(listener);

          return (
            seen.find(
              (message) =>
                (message as { type?: unknown }).type ===
                "sigi:private-mode-answer"
            ) ?? null
          );
        },
        { windowId: scope.windowId, tabId: targetTabId }
      );

    expect(await ask(scope.tabId)).toMatchObject({ privateModeActive: false });

    // A query about another tab stays unanswered: the panel must not let its
    // toggle speak for a tab it does not serve.
    expect(await ask(scope.tabId + 1000)).toBeNull();
  });

  test("answers the private-mode query with the toggle of the current tick", async () => {
    // The panel must answer with the toggle as it is *now*: the worker may
    // ask about private mode in the very tick the user changed it. The
    // synchronous recording itself is covered by `privateModeState.test.ts`;
    // this checks that the panel really reports the new value.
    const sameTick = await panel.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(
        ".tee input[type=checkbox]"
      );
      if (!input) throw new Error("Mode Privat TEE toggle not found");
      input.click();
      return window.__sigiPrivateModeActive?.();
    });
    expect(sameTick).toBe(true);

    await panel.bringToFront();

    const scope = await panel.evaluate(async () => {
      const current = await chrome.windows.getCurrent();
      const tabs = await chrome.tabs.query({
        active: true,
        windowId: current?.id,
      });
      return { windowId: current?.id ?? -1, tabId: tabs[0]?.id ?? -1 };
    });

    const worker = context.serviceWorkers()[0];

    const answer = await worker.evaluate(
      async ({ windowId, tabId }) => {
        const seen: unknown[] = [];
        const listener = (message: unknown) => seen.push(message);
        chrome.runtime.onMessage.addListener(listener);

        await chrome.runtime.sendMessage({
          type: "sigi:private-mode-query",
          requestId: "e2e-private",
          tabId,
          windowId,
        });

        await new Promise((resolve) => setTimeout(resolve, 1_000));
        chrome.runtime.onMessage.removeListener(listener);

        return (
          seen.find(
            (message) =>
              (message as { type?: unknown }).type ===
              "sigi:private-mode-answer"
          ) ?? null
        );
      },
      scope
    );

    expect(answer).toMatchObject({ privateModeActive: true });
  });

  test("ships a ZIP artifact with a valid MV3 manifest", () => {
    const manifest = JSON.parse(
      readFileSync(join(DIST_DIR, "manifest.json"), "utf8")
    ) as {
      manifest_version: number;
      background: { service_worker: string };
      permissions: string[];
    };

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.background.service_worker).toBe("background.js");
    // The stale-payload purge only runs if the alarm permission survived the
    // build, so a manifest regression must fail the suite.
    expect(manifest.permissions).toContain("alarms");
    expect(readdirSync(DIST_DIR)).toContain("sidepanel.html");
    expect(readdirSync(DIST_DIR)).toContain("background.js");

    const zipDir = mkdtempSync(join(tmpdir(), "sigi-zip-"));
    try {
      const zipPath = join(zipDir, "sigi-extension.zip");
      execFileSync("zip", ["-r", zipPath, "."], { cwd: DIST_DIR });

      const entries = listZipEntries(zipPath);
      expect(entries).toContain("manifest.json");
      expect(entries).toContain("background.js");
      expect(entries).toContain("sidepanel.html");
    } finally {
      rmSync(zipDir, { recursive: true, force: true });
    }
  });
});

/** Reads every emitted script below a build directory. */
function readEmittedScripts(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return readEmittedScripts(path);
      return entry.name.endsWith(".js") ? readFileSync(path, "utf8") : "";
    })
    .join("\n");
}

test.describe("the origin of a build", () => {
  test("reads the origin from a .env file and uses it in the manifest and in the bundle", async () => {
    const mode = `e2eorigin-${process.pid}`;
    const origin = "https://dotenv.example.com";
    // The origin is configured through a mode-specific `.env` file, not through
    // the shell environment: a build that only read `process.env` would ship a
    // manifest and a bundle that call two different origins.
    //
    // The mode carries the process id, so two runs of the suite never share
    // the env file or the build directory.
    const envFile = join(EXTENSION_ROOT, `.env.${mode}.local`);
    const outDir = join(
      EXTENSION_ROOT,
      `node_modules/.cache/sigi-origin-build-${process.pid}`
    );

    try {
      writeFileSync(envFile, `VITE_SIGI_CORE_API_URL=${origin}\n`);

      await build({
        root: EXTENSION_ROOT,
        mode,
        logLevel: "error",
        build: { outDir, emptyOutDir: true },
      });

      const manifest = JSON.parse(
        readFileSync(join(outDir, "manifest.json"), "utf8")
      ) as { host_permissions?: string[] };

      // The manifest must cover the origin the bundle calls, otherwise Chrome
      // blocks the request at runtime.
      expect(manifest.host_permissions).toContain(`${origin}/*`);
      expect(readEmittedScripts(outDir)).toContain(origin);
    } finally {
      rmSync(envFile, { force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("keeps the configured origin in the manifest that the release ZIP ships", async () => {
    const mode = `e2erelease-${process.pid}`;
    const origin = "https://release.example.com";
    // The release job packages `apps/chrome-extension/dist` as the ZIP that
    // ships in the GitHub Release, so the manifest in the build output is the
    // one that has to cover the configured origin.
    const envFile = join(EXTENSION_ROOT, `.env.${mode}.local`);
    const outDir = join(
      EXTENSION_ROOT,
      `node_modules/.cache/sigi-release-build-${process.pid}`
    );
    const zipDir = mkdtempSync(join(tmpdir(), "sigi-release-zip-"));

    try {
      writeFileSync(envFile, `VITE_SIGI_CORE_API_URL=${origin}\n`);

      await build({
        root: EXTENSION_ROOT,
        mode,
        logLevel: "error",
        build: { outDir, emptyOutDir: true },
      });

      const zipPath = join(zipDir, "sigi-extension.zip");
      execFileSync("zip", ["-r", zipPath, "."], { cwd: outDir });

      const manifest = JSON.parse(
        execFileSync("unzip", ["-p", zipPath, "manifest.json"], {
          encoding: "utf8",
        })
      ) as { host_permissions?: string[] };

      // The shipped manifest must cover the origin the bundle calls,
      // otherwise Chrome blocks the request at runtime.
      expect(manifest.host_permissions).toContain(`${origin}/*`);
      expect(readEmittedScripts(outDir)).toContain(origin);

      const workflow = readFileSync(
        join(REPO_ROOT, ".github/workflows/release-products.yml"),
        "utf8"
      );

      // The release job ships the generated manifest, so it must check that
      // the build produced it...
      expect(workflow).toContain("apps/chrome-extension/dist/manifest.json");

      // ...and it must never replace it with the checked-in manifest: that
      // copy drops the configured origin from `host_permissions`.
      const manifestCopies = workflow
        .split("\n")
        .filter(
          (line) =>
            /(^|\s)(cp|mv|rsync)(\s|$)/.test(line) &&
            line.includes("manifest.json")
        );
      expect(manifestCopies).toEqual([]);
    } finally {
      rmSync(envFile, { force: true });
      rmSync(outDir, { recursive: true, force: true });
      rmSync(zipDir, { recursive: true, force: true });
    }
  });
});
