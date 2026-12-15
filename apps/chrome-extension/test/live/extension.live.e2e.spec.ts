import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium, expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";

import { DIST_DIR } from "../support/extension.js";
import { startLiveStack, type LiveStack } from "../support/liveStack.js";

/**
 * Simulates the context-menu click that starts the whole chain.
 *
 * A native context menu cannot be opened by an automated browser, so the
 * event is dispatched inside the service worker instead: the real handler
 * runs, asks the real panel about the private mode and stages the real
 * payload in `chrome.storage.session`.
 */
async function stageContextMenuSelection(
  worker: Worker,
  panel: Page,
  selection: string
): Promise<void> {
  const scope = await panel.evaluate(async () => {
    const current = await chrome.windows.getCurrent();
    const tabs = await chrome.tabs.query({
      active: true,
      windowId: current?.id,
    });
    return { windowId: current?.id ?? -1, tabId: tabs[0]?.id ?? -1 };
  });

  await worker.evaluate(
    ({ selection, scope }) => {
      const event = chrome.contextMenus.onClicked as unknown as {
        dispatch?: (info: unknown, tab: unknown) => void;
      };
      if (typeof event.dispatch !== "function") {
        throw new Error(
          "this Chromium build does not expose chrome.contextMenus.onClicked.dispatch, so the context-menu gesture cannot be simulated"
        );
      }
      try {
        event.dispatch(
          {
            menuItemId: "sigi-verify-selection",
            selectionText: selection,
          },
          { id: scope.tabId, windowId: scope.windowId }
        );
      } catch {
        // The side panel cannot be opened without a user gesture, which is
        // expected here: the payload is what this suite is about.
      }
    },
    { selection, scope }
  );
}

/**
 * The live mode drives the real MV3 bundle against a real Core API.
 *
 * Nothing is intercepted: the panel fetches the Core API over HTTP, the Core
 * API runs its production code path and spends real upstream calls through
 * local subnet stubs that count every call. That makes the wiring the shipped
 * wiring, so a regression in it fails here and not only in a manual pass.
 */
test.describe("Sigi Chrome Extension against a live Core API", () => {
  let stack: LiveStack;
  let context: BrowserContext;
  let panel: Page;
  let worker: Worker;
  let userDataDir: string;

  test.beforeAll(async () => {
    // Starting the Core API and building the three packages takes longer
    // than a single test is allowed to run.
    test.setTimeout(240_000);

    stack = await startLiveStack();

    // A fresh profile per run: Chromium refuses to share a profile directory
    // with another instance, and every run needs a clean storage state.
    userDataDir = mkdtempSync(join(tmpdir(), "sigi-mv3-live-"));

    context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      headless: true,
      args: [
        `--disable-extensions-except=${DIST_DIR}`,
        `--load-extension=${DIST_DIR}`,
      ],
    });

    worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const extensionId = new URL(worker.url()).host;

    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await panel.waitForSelector(".app__title");
  });

  test.afterAll(async () => {
    await context?.close();
    if (userDataDir) rmSync(userDataDir, { recursive: true, force: true });
    await stack?.stop();
  });

  test("verifies a text claim through the real Core API and spends upstream calls", async () => {
    const before = stack.counters();

    // The Core API caches a verdict per content hash, so every test verifies
    // its own text: a cache hit would not spend an upstream call at all.
    await panel.fill("textarea", `a claim about the weather ${Date.now()}`);
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();

    await expect(panel.locator(".badge")).toHaveText("SUSPICIOUS");
    await expect(panel.locator(".score__value")).toHaveText("50/100");
    await expect(panel.locator(".reasons li")).toHaveCount(3);
    await expect(panel.locator(".sources .source")).toHaveCount(1);
    await expect(panel.locator(".signals tbody tr")).toHaveCount(5);

    const after = stack.counters();
    // The standard path calls Desearch, the evidence evaluator and the scam
    // guard; the image forensics subnet and the TEE stay untouched for text.
    expect(after.SN22_DESEARCH).toBe(before.SN22_DESEARCH + 1);
    expect(after.SN64_CHUTES).toBe(before.SN64_CHUTES + 1);
    expect(after.SN23_TRISHOOL).toBe(before.SN23_TRISHOOL + 1);
    expect(after.SN34_BITMIND).toBe(before.SN34_BITMIND);
    expect(after.SN4_TARGON).toBe(before.SN4_TARGON);
  });

  test("verifies a link against the real Core API and shows the real source", async () => {
    const before = stack.counters();

    await panel.getByRole("button", { name: "Link" }).click();
    await panel
      .locator('input[type="url"]')
      .fill(`https://news.example.com/live-claim-${Date.now()}`);
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();

    await expect(panel.locator(".verdict")).toBeVisible();
    await expect(panel.locator(".badge")).toHaveText("SUSPICIOUS");

    // The source comes from the subnet stub through the Core API, not from a
    // mocked response.
    await expect(panel.locator(".sources .source a")).toHaveAttribute(
      "href",
      /https:\/\/news\.example\.com\/live-claim-\d+/
    );

    const after = stack.counters();
    expect(after.SN22_DESEARCH).toBe(before.SN22_DESEARCH + 1);
    expect(after.SN64_CHUTES).toBe(before.SN64_CHUTES + 1);
    expect(after.SN23_TRISHOOL).toBe(before.SN23_TRISHOOL + 1);
    expect(after.SN4_TARGON).toBe(before.SN4_TARGON);
  });

  test("runs the private-mode TEE against the real Targon path and leaves no storage trace", async () => {
    const before = stack.counters();
    const secret = `a confidential transcript ${Date.now()}`;

    await panel.locator(".tee input[type=checkbox]").check();
    await panel.fill("textarea", secret);
    await panel.getByRole("button", { name: "Verify with Sigi" }).click();

    await expect(panel.locator(".badge")).toHaveText("SUSPICIOUS");
    await expect(panel.locator(".score__value")).toHaveText("58/100");

    const after = stack.counters();
    // The private mode is a single hop: only the TEE subnet is called.
    expect(after.SN4_TARGON).toBe(before.SN4_TARGON + 1);
    expect(after.SN22_DESEARCH).toBe(before.SN22_DESEARCH);
    expect(after.SN64_CHUTES).toBe(before.SN64_CHUTES);
    expect(after.SN23_TRISHOOL).toBe(before.SN23_TRISHOOL);
    expect(after.SN34_BITMIND).toBe(before.SN34_BITMIND);

    // Neither storage area may hold the TEE payload or the verdict.
    const stored = await panel.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      session: await chrome.storage.session.get(null),
    }));
    expect(JSON.stringify(stored.local)).not.toContain(secret);
    expect(JSON.stringify(stored.session)).not.toContain(secret);
    expect(JSON.stringify(stored.session)).not.toContain("reasons");

    await panel.locator(".tee input[type=checkbox]").uncheck();
  });

  test("hands a context-menu payload from the service worker to the panel", async () => {
    const before = stack.counters();
    const claim = `a selection the worker stages ${Date.now()}`;

    await stageContextMenuSelection(worker, panel, claim);

    // The worker stages the payload, the panel consumes it and verifies it
    // on its own — the same chain a right-click starts.
    await expect(panel.locator("textarea")).toHaveValue(claim);
    await expect(panel.locator(".badge")).toHaveText("SUSPICIOUS");

    const after = stack.counters();
    expect(after.SN22_DESEARCH).toBe(before.SN22_DESEARCH + 1);
    expect(after.SN64_CHUTES).toBe(before.SN64_CHUTES + 1);
    expect(after.SN23_TRISHOOL).toBe(before.SN23_TRISHOOL + 1);
  });

  test("stages no context-menu payload while the private mode is on", async () => {
    const before = stack.counters();
    const claim = `a selection that must never be stored ${Date.now()}`;

    await panel.locator(".tee input[type=checkbox]").check();
    await stageContextMenuSelection(worker, panel, claim);

    // The worker refuses to stage the payload and tells the panel why.
    await expect(
      panel.locator(".hint", {
        hasText: "Private Mode ignores context-menu payloads",
      })
    ).toBeVisible();

    // Nothing was written to storage and nothing was sent to a subnet.
    const stored = await panel.evaluate(async () =>
      chrome.storage.session.get(null)
    );
    expect(JSON.stringify(stored)).not.toContain(claim);
    expect(stack.counters()).toEqual(before);

    await panel.locator(".tee input[type=checkbox]").uncheck();
  });
});
