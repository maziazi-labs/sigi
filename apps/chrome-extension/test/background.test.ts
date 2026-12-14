import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PENDING_STORAGE_KEY,
  PENDING_PURGE_ALARM,
  PRIVATE_MODE_QUERY_MESSAGE,
} from "../src/lib/constants.js";

interface ChromeMock {
  runtime: {
    onInstalled: { addListener: (fn: () => void) => void };
    onStartup: { addListener: (fn: () => void) => void };
    onMessage: {
      addListener: (
        fn: (
          message: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (response: unknown) => void
        ) => boolean
      ) => void;
    };
    sendMessage: (message: unknown) => Promise<unknown>;
    lastError?: unknown;
  };
  contextMenus: {
    removeAll: (cb: () => void) => void;
    create: (item: unknown, cb?: () => void) => void;
    onClicked: { addListener: (fn: (info: unknown, tab: unknown) => void) => void };
  };
  action: { onClicked: { addListener: (fn: (tab: unknown) => void) => void } };
  storage: {
    session: {
      get: (key: string) => Promise<Record<string, unknown>>;
      set: (items: Record<string, unknown>) => Promise<void>;
      remove: (key: string) => Promise<void>;
    };
  };
  alarms: {
    create: (name: string, options: unknown) => void;
    get: (name: string) => Promise<unknown>;
    onAlarm: { addListener: (fn: (alarm: { name: string }) => void) => void };
  };
  sidePanel: { open: (options: unknown) => Promise<void> };
}

interface MockOptions {
  /** What the panel answers: private mode on or off. */
  privateModeActive?: boolean;
  /** When false, no panel answers the query at all. */
  answers?: boolean;
  /** When set, the panel answers with this tab id instead of the requested one. */
  answerTabId?: number;
}

const TAB_ID = 42;

function createChromeMock(options: MockOptions = {}): {
  chrome: ChromeMock;
  session: Map<string, unknown>;
  setCalls: Record<string, unknown>[];
  openCalls: unknown[];
  queries: unknown[];
  createdAlarms: string[];
  fireContextMenu: (info: unknown, tab: unknown) => void;
  fireAlarm: (name: string) => void;
} {
  const session = new Map<string, unknown>();
  const setCalls: Record<string, unknown>[] = [];
  const openCalls: unknown[] = [];
  const queries: unknown[] = [];
  const createdAlarms: string[] = [];
  let contextMenuListener: (info: unknown, tab: unknown) => void = () => undefined;
  let alarmListener: (alarm: { name: string }) => void = () => undefined;

  const chrome: ChromeMock = {
    runtime: {
      onInstalled: { addListener: () => undefined },
      onStartup: { addListener: () => undefined },
      onMessage: { addListener: () => undefined },
      // Simulates the Side Panel answering the private-mode query.
      sendMessage: async (message: unknown) => {
        const type = (message as { type?: unknown })?.type;
        if (type !== PRIVATE_MODE_QUERY_MESSAGE) return undefined;
        queries.push(message);
        if (options.answers === false) return undefined;
        const requestedTabId = (message as { tabId?: unknown }).tabId;
        return {
          privateModeActive: options.privateModeActive === true,
          tabId: options.answerTabId ?? requestedTabId,
        };
      },
    },
    contextMenus: {
      removeAll: (cb) => cb(),
      create: () => undefined,
      onClicked: {
        addListener: (fn) => {
          contextMenuListener = fn;
        },
      },
    },
    action: { onClicked: { addListener: () => undefined } },
    storage: {
      session: {
        get: async (key) =>
          session.has(key) ? { [key]: session.get(key) } : {},
        set: async (items) => {
          setCalls.push(items);
          for (const [key, value] of Object.entries(items)) session.set(key, value);
        },
        remove: async (key) => {
          session.delete(key);
        },
      },
    },
    alarms: {
      create: (name) => {
        createdAlarms.push(name);
      },
      get: async (name) =>
        createdAlarms.includes(name) ? { name } : undefined,
      onAlarm: {
        addListener: (fn) => {
          alarmListener = fn;
        },
      },
    },
    sidePanel: {
      open: async (options) => {
        openCalls.push(options);
      },
    },
  };

  return {
    chrome,
    session,
    setCalls,
    openCalls,
    queries,
    createdAlarms,
    fireContextMenu: (info, tab) => contextMenuListener(info, tab),
    fireAlarm: (name) => alarmListener({ name }),
  };
}

/** Loads `background.ts` against a fresh chrome mock. */
async function loadBackground(chrome: ChromeMock): Promise<void> {
  (globalThis as unknown as { chrome: ChromeMock }).chrome = chrome;
  vi.resetModules();
  await import("../src/background.js");
}

/** Lets the worker's async staging settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const SELECTION_CLICK = {
  menuItemId: "sigi-verify-selection",
  selectionText: "sensitive claim about the election",
};

const TAB = { id: TAB_ID };

describe("service worker staging", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("stages the selection in chrome.storage.session outside private mode", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    expect(mock.session.get(PENDING_STORAGE_KEY)).toMatchObject({
      type: "text",
      text: "sensitive claim about the election",
    });
  });

  it("stages nothing while Mode Privat TEE is active", async () => {
    const mock = createChromeMock({ privateModeActive: true });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
    expect(mock.setCalls.some((call) => PENDING_STORAGE_KEY in call)).toBe(
      false
    );
  });

  it("asks the panel instead of relying on a cached flag", async () => {
    const mock = createChromeMock({ privateModeActive: true });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    // A restarted worker has no cached state, so it must consult the panel.
    expect(mock.queries).toContainEqual({
      type: PRIVATE_MODE_QUERY_MESSAGE,
      tabId: TAB_ID,
    });
  });

  it("opens the side panel without awaiting before the gesture", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);

    // The open call must be dispatched synchronously inside the listener.
    expect(mock.openCalls).toEqual([{ tabId: 42 }]);
  });

  it("stages nothing when no panel answers the query", async () => {
    const mock = createChromeMock({ answers: false });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    // The worker retries until its deadline, so the staging settles later.
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // An unanswered query is not a "not private" answer: fail closed.
    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
    expect(mock.setCalls.some((call) => PENDING_STORAGE_KEY in call)).toBe(
      false
    );
  }, 10_000);

  it("ignores an answer that comes from a panel of another tab", async () => {
    const mock = createChromeMock({ answerTabId: TAB_ID + 1 });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // The panel of another tab must not be able to answer for this tab.
    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);

    // A foreign answer is ignored like an unanswered query: the worker waits
    // between attempts instead of flooding the messaging channel.
    expect(mock.queries.length).toBeLessThanOrEqual(20);
  }, 10_000);

  it("purges a staged payload that nobody consumed", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    const stale = { type: "text", text: "old payload", ts: Date.now() - 10 * 60 * 1000 };
    mock.session.set(PENDING_STORAGE_KEY, stale);

    mock.fireAlarm(PENDING_PURGE_ALARM);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
  });

  it("keeps a staged payload that is still fresh", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    const fresh = { type: "text", text: "fresh payload", ts: Date.now() };
    mock.session.set(PENDING_STORAGE_KEY, fresh);

    mock.fireAlarm(PENDING_PURGE_ALARM);
    await flush();

    expect(mock.session.get(PENDING_STORAGE_KEY)).toMatchObject({
      text: "fresh payload",
    });
  });

  it("registers the purge alarm once and keeps its schedule", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);
    await flush();

    expect(mock.createdAlarms).toEqual([PENDING_PURGE_ALARM]);

    // A worker restart must not replace the alarm: re-creating it would reset
    // the schedule, and the worker restarts every ~30 s while idle.
    await loadBackground(mock.chrome);
    await flush();

    expect(mock.createdAlarms).toEqual([PENDING_PURGE_ALARM]);
  });
});
