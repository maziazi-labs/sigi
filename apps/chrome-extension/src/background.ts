import {
  PENDING_STORAGE_KEY,
  PRIVATE_MODE_QUERY_MESSAGE,
} from "./lib/constants.js";
import type { ContentType, PendingVerification } from "./lib/types.js";

/** How long the worker waits for the Side Panel to answer the mode query. */
const PRIVATE_MODE_QUERY_TIMEOUT_MS = 300;

const CONTEXT_MENUS: Array<{
  id: string;
  title: string;
  contexts: chrome.contextMenus.ContextType[];
}> = [
  {
    id: "sigi-verify-selection",
    title: "Verify selection with Sigi",
    contexts: ["selection"],
  },
  {
    id: "sigi-verify-image",
    title: "Verify image with Sigi",
    contexts: ["image"],
  },
  {
    id: "sigi-verify-link",
    title: "Verify link with Sigi",
    contexts: ["link"],
  },
];

function registerContextMenus(): void {
  // removeAll keeps the registration idempotent across extension updates.
  chrome.contextMenus.removeAll(() => {
    for (const item of CONTEXT_MENUS) {
      chrome.contextMenus.create(item, () => {
        // Reading lastError prevents "Cannot create item with duplicate id"
        // warnings from surfacing as unhandled runtime errors.
        void chrome.runtime.lastError;
      });
    }
  });
}

chrome.runtime.onInstalled.addListener(registerContextMenus);
chrome.runtime.onStartup.addListener(registerContextMenus);

function contentTypeForMenu(menuItemId: string | number): ContentType | null {
  switch (menuItemId) {
    case "sigi-verify-image":
      return "image";
    case "sigi-verify-link":
      return "url";
    case "sigi-verify-selection":
      return "text";
    default:
      return null;
  }
}

function buildPending(
  info: chrome.contextMenus.OnClickData
): PendingVerification | null {
  const type = contentTypeForMenu(info.menuItemId);
  if (!type) return null;

  const pending: PendingVerification = { type, ts: Date.now() };
  if (type === "text") pending.text = info.selectionText;
  if (type === "url") pending.url = info.linkUrl;
  if (type === "image") pending.media_url = info.srcUrl;
  return pending;
}

/**
 * Opens the Side Panel from a real user gesture. This helper must only be
 * called synchronously from a `contextMenus.onClicked` / `action.onClicked`
 * listener: any `await` before `chrome.sidePanel.open()` invalidates the
 * gesture and Chrome rejects the call.
 */
function openSidePanel(tab: chrome.tabs.Tab): void {
  const options =
    tab.id !== undefined
      ? { tabId: tab.id }
      : tab.windowId !== undefined
        ? { windowId: tab.windowId }
        : null;
  if (!options) return;

  chrome.sidePanel
    .open(options)
    .catch((error: unknown) =>
      console.error("[sigi] failed to open side panel", error)
    );
}

/**
 * Asks the open Side Panel whether Mode Privat TEE is currently on.
 *
 * The panel owns the toggle and is the single source of truth, so the worker
 * asks it rather than keeping its own copy. A copy would go stale: an MV3
 * service worker is torn down while idle, and a worker that forgot private
 * mode was on would stage a context-menu payload — copying selected page text
 * into `chrome.storage.session`.
 *
 * A missing or slow panel is treated as "not private": the toggle lives in
 * the panel, so a panel that cannot answer is not in private mode. The panel
 * itself also refuses to consume staged content while private mode is on, so
 * the fail-closed guarantee does not depend on this answer.
 */
async function isPrivateModeActive(): Promise<boolean> {
  try {
    const response = await Promise.race([
      chrome.runtime.sendMessage({ type: PRIVATE_MODE_QUERY_MESSAGE }),
      new Promise((resolve) =>
        setTimeout(() => resolve(undefined), PRIVATE_MODE_QUERY_TIMEOUT_MS)
      ),
    ]);
    const active = (response as { privateModeActive?: unknown } | undefined)
      ?.privateModeActive;
    return active === true;
  } catch {
    // No panel is listening — it may not be open yet.
    return false;
  }
}

/**
 * Stages the context-menu payload for the Side Panel to pick up.
 *
 * In Mode Privat TEE nothing is staged: the selected page text must never
 * reach `chrome.storage.session`. The panel also refuses to consume staged
 * content while private mode is active.
 */
async function stagePending(pending: PendingVerification): Promise<void> {
  try {
    if (await isPrivateModeActive()) return;
    await chrome.storage.session.set({ [PENDING_STORAGE_KEY]: pending });
  } catch (error) {
    console.error("[sigi] failed to stage pending verification", error);
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const pending = buildPending(info);
  if (!pending || !tab) return;

  // `sidePanel.open()` is called first and synchronously: it must run inside the
  // user gesture, so nothing may be awaited before it. Staging happens after.
  openSidePanel(tab);
  void stagePending(pending);
});

chrome.action.onClicked.addListener((tab) => {
  openSidePanel(tab);
});
