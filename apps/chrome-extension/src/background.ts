import { PENDING_STORAGE_KEY } from "./lib/constants.js";
import type { ContentType, PendingVerification } from "./lib/types.js";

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

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const pending = buildPending(info);
  if (!pending || !tab) return;

  // Dispatch the storage write first so the Side Panel cannot mount before the
  // payload exists. Both calls are fired synchronously; `sidePanel.open()` is
  // deliberately not awaited to preserve the user-gesture token.
  chrome.storage.session
    .set({ [PENDING_STORAGE_KEY]: pending })
    .catch((error: unknown) =>
      console.error("[sigi] failed to store pending verification", error)
    );
  openSidePanel(tab);
});

chrome.action.onClicked.addListener((tab) => {
  openSidePanel(tab);
});
