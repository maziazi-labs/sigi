import {
  PENDING_PURGE_ALARM,
  PENDING_PURGE_PERIOD_MINUTES,
  PENDING_STORAGE_KEY,
  PRIVATE_MODE_QUERY_DEADLINE_MS,
  PRIVATE_MODE_QUERY_MESSAGE,
  PRIVATE_MODE_QUERY_RETRY_MS,
} from "./lib/constants.js";
import { isStalePending } from "./lib/verdict.js";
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

/**
 * Waits for `promise` at most `ms` milliseconds.
 *
 * `chrome.runtime.sendMessage` never rejects when a listener exists but stays
 * silent: the channel is held open until the listener's context goes away.
 * A panel of another tab therefore blocks the worker's query for as long as it
 * lives, so the attempt must be bounded by the query deadline instead.
 *
 * A rejection ("no receiver yet") and a timeout are both "no answer": the
 * caller retries.
 */
async function withDeadline<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  // The guarded promise also swallows a late rejection of a losing attempt.
  const guarded = promise.then(
    (value) => value,
    () => undefined
  );

  try {
    return await Promise.race([guarded, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Asks the Side Panel of `tabId` whether Mode Privat TEE is currently on.
 *
 * The panel owns the toggle and is the single source of truth, so the worker
 * asks it rather than keeping its own copy. A copy would go stale: an MV3
 * service worker is torn down while idle, and a worker that forgot private
 * mode was on would stage a context-menu payload — copying selected page text
 * into `chrome.storage.session`.
 *
 * The query is **scoped to the tab**: every open panel listens for it, and
 * the first response wins, so a panel that belongs to another tab must not
 * answer for this one. A panel answers only when it is the panel of
 * `tabId`, and it repeats the tab id back so the worker can verify that the
 * answer really came from the panel it asked.
 *
 * The panel is opened by the very click that triggers this query, so it is
 * usually still loading. The worker therefore retries until the panel answers
 * or the deadline passes.
 *
 * Returns `null` when no panel answered in time. An unanswered query is not
 * a "not private" answer: the caller must fail closed.
 */
async function queryPrivateMode(tabId: number): Promise<boolean | null> {
  const deadline = Date.now() + PRIVATE_MODE_QUERY_DEADLINE_MS;

  while (Date.now() < deadline) {
    const response = (await withDeadline(
      chrome.runtime.sendMessage({ type: PRIVATE_MODE_QUERY_MESSAGE, tabId }),
      deadline - Date.now()
    )) as { privateModeActive?: unknown; tabId?: unknown } | undefined;

    // A panel of another tab answered: it does not speak for this tab, so the
    // answer is ignored and the query is retried like an unanswered one.
    const isForeignAnswer = response !== undefined && response.tabId !== tabId;

    if (!isForeignAnswer) {
      const active = response?.privateModeActive;
      if (typeof active === "boolean") return active;
    }

    await new Promise((resolve) =>
      setTimeout(resolve, PRIVATE_MODE_QUERY_RETRY_MS)
    );
  }
  return null;
}

/**
 * Stages the context-menu payload for the Side Panel to pick up.
 *
 * In Mode Privat TEE nothing is staged: the selected page text must never
 * reach `chrome.storage.session`. The same holds when the panel does not
 * answer at all — an unknown state is not a "not private" answer, so the
 * payload is dropped instead of being written to storage on a guess. The
 * panel also refuses to consume staged content while private mode is active.
 */
async function stagePending(
  pending: PendingVerification,
  tabId: number
): Promise<void> {
  try {
    const privateMode = await queryPrivateMode(tabId);
    if (privateMode !== false) return;
    await chrome.storage.session.set({ [PENDING_STORAGE_KEY]: pending });
  } catch (error) {
    console.error("[sigi] failed to stage pending verification", error);
  }
}

/**
 * Removes a staged payload that nobody consumed.
 *
 * `PENDING_TTL_MS` was only consulted when the panel read the payload, so a
 * payload whose panel was never opened stayed in `chrome.storage.session`
 * until the browser restarted. The sweep runs on its own alarm, so the
 * payload disappears even when no panel is ever opened.
 */
async function purgeStalePending(): Promise<void> {
  try {
    const stored = await chrome.storage.session.get(PENDING_STORAGE_KEY);
    const pending = stored[PENDING_STORAGE_KEY] as PendingVerification | undefined;
    if (!pending || typeof pending.ts !== "number") return;
    if (!isStalePending(pending.ts)) return;
    await chrome.storage.session.remove(PENDING_STORAGE_KEY);
  } catch (error) {
    console.error("[sigi] failed to purge stale pending verification", error);
  }
}

/**
 * Registers the purge alarm, but only when it does not exist yet.
 *
 * Alarms survive the service worker, and creating one with an existing name
 * replaces it — which would restart its schedule. The worker is torn down
 * while idle (~30 s), so re-creating the alarm on every start would keep
 * pushing it further away and it would never fire.
 */
async function ensurePurgeAlarm(): Promise<void> {
  try {
    const existing = await chrome.alarms.get(PENDING_PURGE_ALARM);
    if (existing) return;
    chrome.alarms.create(PENDING_PURGE_ALARM, {
      periodInMinutes: PENDING_PURGE_PERIOD_MINUTES,
    });
  } catch (error) {
    console.error("[sigi] failed to register the purge alarm", error);
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== PENDING_PURGE_ALARM) return;
  void purgeStalePending();
});

void ensurePurgeAlarm();
// The worker is torn down while idle, so the sweep also runs on every start.
void purgeStalePending();

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const pending = buildPending(info);
  if (!pending || !tab) return;

  // `sidePanel.open()` is called first and synchronously: it must run inside the
  // user gesture, so nothing may be awaited before it. Staging happens after.
  openSidePanel(tab);

  // Without a tab id the private-mode query cannot be scoped, and an unscoped
  // query can be answered by a panel of another tab. Stage nothing.
  if (tab.id === undefined) return;
  void stagePending(pending, tab.id);
});

chrome.action.onClicked.addListener((tab) => {
  openSidePanel(tab);
});
