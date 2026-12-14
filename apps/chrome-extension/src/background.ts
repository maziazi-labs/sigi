import {
  PENDING_DECLINED_MESSAGE,
  PENDING_STORAGE_KEY,
  PRIVATE_MODE_QUERY_DEADLINE_MS,
  PRIVATE_MODE_QUERY_MESSAGE,
  PRIVATE_MODE_QUERY_RETRY_MS,
  PRIVATE_MODE_QUERY_TIMEOUT_MS,
  STALE_PENDING_ALARM,
  STALE_PENDING_PURGE_PERIOD_MINUTES,
} from "./lib/constants.js";
import {
  isPrivateModeAnswer,
  isPrivateModeAnswerFor,
  type PrivateModeAnswer,
  type PrivateModeQuery,
} from "./lib/privateModeProtocol.js";
import type { ContentType, PendingVerification } from "./lib/types.js";
import { isStalePending } from "./lib/verdict.js";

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

/**
 * Schedules the wake-up that removes staged payloads nobody consumed.
 *
 * The alarm is the only way to purge a payload that went stale while no panel
 * was open: the service worker is torn down while idle, so without a periodic
 * alarm the payload would sit in `chrome.storage.session` until the browser
 * restarts.
 */
function scheduleStalePurge(): void {
  chrome.alarms.create(STALE_PENDING_ALARM, {
    periodInMinutes: STALE_PENDING_PURGE_PERIOD_MINUTES,
  });
}

chrome.runtime.onInstalled.addListener(() => {
  registerContextMenus();
  scheduleStalePurge();
});
chrome.runtime.onStartup.addListener(() => {
  registerContextMenus();
  scheduleStalePurge();
  void purgeStalePending();
});

// The alarm must exist whenever the worker runs, not only after an install:
// an unpacked reload clears the alarms without firing `onInstalled`, and a
// worker that is revived after being torn down sees neither event. Creating an
// alarm with an existing name replaces it, so this is idempotent.
scheduleStalePurge();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === STALE_PENDING_ALARM) void purgeStalePending();
});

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

/** The question the worker is currently waiting an answer for. */
interface ActiveQuery {
  requestId: string;
  tabId: number;
  windowId: number;
  resolve: (privateModeActive: boolean) => void;
}

let activeQuery: ActiveQuery | null = null;

/**
 * Collects the panel's answer to a private-mode query.
 *
 * The answer is matched against the question that is still open: same request
 * id, same tab, same window. An answer from a panel that serves another tab
 * is ignored, so a panel whose toggle differs can never speak for the tab the
 * user acted in.
 */
chrome.runtime.onMessage.addListener((message: unknown) => {
  if (!isPrivateModeAnswer(message)) return false;

  const query = activeQuery;
  if (!query) return false;

  const answer = message as PrivateModeAnswer;
  if (!isPrivateModeAnswerFor(answer, query)) return false;

  activeQuery = null;
  query.resolve(answer.privateModeActive);
  return false;
});

/** Sends the question to every open panel. */
function broadcastQuery(query: PrivateModeQuery): void {
  void chrome.runtime.sendMessage(query).catch(() => undefined);
}

/** Tells the panel that its context-menu payload was not staged. */
function broadcastDecline(query: PrivateModeQuery, reason: "private-mode"): void {
  void chrome.runtime
    .sendMessage({
      type: PENDING_DECLINED_MESSAGE,
      requestId: query.requestId,
      tabId: query.tabId,
      windowId: query.windowId,
      reason,
    })
    .catch(() => undefined);
}

/**
 * Asks the open Side Panel whether Mode Privat TEE is currently on for the
 * tab the user acted in.
 *
 * The panel owns the toggle and is the single source of truth, so the worker
 * asks it rather than keeping its own copy. A copy would go stale: an MV3
 * service worker is torn down while idle, and a worker that forgot private
 * mode was on would stage a context-menu payload — copying selected page text
 * into `chrome.storage.session`.
 *
 * The question names the tab and the window, so only the panel that serves
 * that tab may answer, and it carries a request id so the answer cannot be
 * confused with the answer to an older question.
 *
 * The question is repeated while it waits, because a panel opened by the same
 * gesture still has to load its listener.
 *
 * Returns `null` when no panel answered. The caller then fails closed: a
 * payload that nobody vouched for is never written to storage.
 */
function askPanelPrivateMode(
  tab: chrome.tabs.Tab
): Promise<{ query: PrivateModeQuery; privateModeActive: boolean | null }> {
  const tabId = tab.id;
  const windowId = tab.windowId;
  if (tabId === undefined || windowId === undefined) {
    return Promise.resolve({
      query: {
        type: PRIVATE_MODE_QUERY_MESSAGE,
        requestId: "",
        tabId: 0,
        windowId: 0,
      },
      privateModeActive: null,
    });
  }

  const requestId = crypto.randomUUID();
  const query: PrivateModeQuery = {
    type: PRIVATE_MODE_QUERY_MESSAGE,
    requestId,
    tabId,
    windowId,
  };

  return new Promise((resolve) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setInterval> | undefined;

    const finish = (privateModeActive: boolean | null) => {
      if (settled) return;
      settled = true;
      if (deadline !== undefined) clearTimeout(deadline);
      if (retry !== undefined) clearInterval(retry);
      if (activeQuery?.requestId === requestId) activeQuery = null;
      resolve({ query, privateModeActive });
    };

    activeQuery = {
      requestId,
      tabId,
      windowId,
      resolve: (privateModeActive) => finish(privateModeActive),
    };

    deadline = setTimeout(
      () => finish(null),
      PRIVATE_MODE_QUERY_TIMEOUT_MS
    );
    retry = setInterval(
      () => broadcastQuery(query),
      PRIVATE_MODE_QUERY_RETRY_MS
    );
    broadcastQuery(query);
  });
}

/**
 * Removes a staged payload that nobody consumed.
 *
 * `PENDING_TTL_MS` is only checked when the panel reads the payload, so a
 * payload staged for a panel that is never opened would otherwise stay in
 * `chrome.storage.session` until the browser restarts.
 */
async function purgeStalePending(): Promise<void> {
  try {
    const stored = await chrome.storage.session.get(PENDING_STORAGE_KEY);
    const pending = stored[PENDING_STORAGE_KEY] as PendingVerification | undefined;
    if (!pending) return;

    if (typeof pending.ts !== "number" || isStalePending(pending.ts)) {
      await chrome.storage.session.remove(PENDING_STORAGE_KEY);
    }
  } catch (error) {
    console.error("[sigi] failed to purge stale pending verification", error);
  }
}

/**
 * Removes whatever payload is staged.
 *
 * Used while private mode is on: no selected text may stay in browser
 * storage, not even a payload that was staged before the mode was enabled.
 */
async function clearPending(): Promise<void> {
  try {
    await chrome.storage.session.remove(PENDING_STORAGE_KEY);
  } catch (error) {
    console.error("[sigi] failed to clear pending verification", error);
  }
  return null;
}

/**
 * Stages the context-menu payload for the Side Panel to pick up.
 *
 * In Mode Privat TEE nothing is staged: the selected page text must never
 * reach `chrome.storage.session`. The payload is also not staged when no
 * panel vouched for it — a missing answer fails closed instead of guessing
 * that private mode is off.
 */
async function stagePending(
  pending: PendingVerification,
  tab: chrome.tabs.Tab
): Promise<void> {
  const { query, privateModeActive } = await askPanelPrivateMode(tab);

  if (privateModeActive === true) {
    // Drop whatever an earlier gesture left behind: in private mode no
    // selected text may linger in browser storage.
    await clearPending();
    broadcastDecline(query, "private-mode");
    return;
  }

  if (privateModeActive === null) {
    // No panel answered, so nobody vouched for the payload. Fail closed and
    // leave the storage untouched.
    console.warn(
      "[sigi] no panel answered the private-mode query; the context-menu payload was not staged"
    );
    return;
  }

  try {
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
  void stagePending(pending, tab);
});

chrome.action.onClicked.addListener((tab) => {
  openSidePanel(tab);
});
