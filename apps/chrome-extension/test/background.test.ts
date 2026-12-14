import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PENDING_STORAGE_KEY,
  PENDING_DECLINED_MESSAGE,
  PRIVATE_MODE_QUERY_MESSAGE,
  STALE_PENDING_ALARM,
} from "../src/lib/constants.js";
import { isPrivateModeQuery } from "../src/lib/privateModeProtocol.js";
import { respondToPrivateModeQuery } from "../src/sidepanel/privateModeResponder.js";
import { setPrivateModeActive } from "../src/sidepanel/privateModeState.js";

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void
) => boolean;

interface ChromeMock {
  runtime: {
    onInstalled: { addListener: (fn: () => void) => void };
    onStartup: { addListener: (fn: () => void) => void };
    onMessage: { addListener: (fn: MessageListener) => void };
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
    onAlarm: { addListener: (fn: (alarm: { name: string }) => void) => void };
  };
  sidePanel: { open: (options: unknown) => Promise<void> };
}

interface PanelStub {
  /** The window the panel belongs to. */
  windowId: number | undefined;
  /** The tab the panel shows. */
  servedTabId: number | undefined;
  /** Whether Mode Privat TEE is on in that panel. */
  privateModeActive: boolean;
}

interface Mock {
  chrome: ChromeMock;
  session: Map<string, unknown>;
  setCalls: Record<string, unknown>[];
  openCalls: unknown[];
  /** Every message the worker broadcast. */
  broadcasts: unknown[];
  /** Every alarm the worker created. */
  createdAlarms: string[];
  fireContextMenu: (info: unknown, tab: unknown) => void;
  fireAlarm: (name: string) => void;
  fireStartup: () => void;
}

/**
 * Builds a chrome mock with one open panel.
 *
 * The panel answers the worker's question with the real responder, so the
 * scoping rules under test are the ones that ship.
 */
function createChromeMock(panel: Partial<PanelStub> = {}): Mock {
  const session = new Map<string, unknown>();
  const setCalls: Record<string, unknown>[] = [];
  const openCalls: unknown[] = [];
  const broadcasts: unknown[] = [];
  const createdAlarms: string[] = [];

  const panelStub: PanelStub = {
    windowId: 7,
    servedTabId: 42,
    privateModeActive: false,
    ...panel,
  };

  let contextMenuListener: (info: unknown, tab: unknown) => void = () => undefined;
  let alarmListener: (alarm: { name: string }) => void = () => undefined;
  let startupListener: () => void = () => undefined;
  const messageListeners: MessageListener[] = [];

  const deliver = (message: unknown) => {
    for (const listener of [...messageListeners]) {
      listener(message, {} as chrome.runtime.MessageSender, () => undefined);
    }
  };

  const chrome: ChromeMock = {
    runtime: {
      onInstalled: { addListener: () => undefined },
      onStartup: {
        addListener: (fn) => {
          startupListener = fn;
        },
      },
      onMessage: {
        addListener: (fn) => {
          messageListeners.push(fn);
        },
      },
      sendMessage: async (message: unknown) => {
        broadcasts.push(message);

        if (isPrivateModeQuery(message)) {
          // The panel answers with its own toggle.
          setPrivateModeActive(panelStub.privateModeActive);

          void respondToPrivateModeQuery(message, {
            windowId: panelStub.windowId,
            servedTabId: async () => panelStub.servedTabId,
            send: async (answer) => {
              deliver(answer);
            },
          }).catch(() => undefined);
        }

        return undefined;
      },
      lastError: undefined,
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
      create: (name: string) => {
        createdAlarms.push(name);
      },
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
    broadcasts,
    createdAlarms,
    fireContextMenu: (info, tab) => contextMenuListener(info, tab),
    fireAlarm: (name) => alarmListener({ name }),
    fireStartup: () => startupListener(),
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

const IMAGE_CLICK = {
  menuItemId: "sigi-verify-image",
  srcUrl: "https://cdn.example.com/photo.png",
};

const LINK_CLICK = {
  menuItemId: "sigi-verify-link",
  linkUrl: "https://news.example.com/article",
};

const TAB = { id: 42, windowId: 7 };

describe("service worker staging", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setPrivateModeActive(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    setPrivateModeActive(false);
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

  it("clears a payload that was staged before private mode was enabled", async () => {
    const mock = createChromeMock({ privateModeActive: true });
    mock.session.set(PENDING_STORAGE_KEY, {
      type: "text",
      text: "claim from an earlier gesture",
      ts: Date.now(),
    });

    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
  });

  it("tells the panel that the payload was not staged", async () => {
    const mock = createChromeMock({ privateModeActive: true });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    const decline = mock.broadcasts.find(
      (message) =>
        (message as { type?: unknown }).type === PENDING_DECLINED_MESSAGE
    );
    expect(decline).toMatchObject({
      reason: "private-mode",
      tabId: 42,
      windowId: 7,
    });
  });

  it("asks the panel about the tab the user acted in", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    const query = mock.broadcasts.find(
      (message) =>
        (message as { type?: unknown }).type === PRIVATE_MODE_QUERY_MESSAGE
    );

    expect(query).toMatchObject({ tabId: 42, windowId: 7 });
    expect((query as { requestId?: unknown }).requestId).toEqual(
      expect.any(String)
    );
  });

  it("does not stage when a panel that serves another tab answers", async () => {
    vi.useFakeTimers();
    const mock = createChromeMock({ servedTabId: 99 });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    // The answer of a panel for another tab is ignored, so the worker waits
    // for the query to time out and must fail closed.
    await vi.advanceTimersByTimeAsync(3_000);

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
  });

  it("does not stage when a panel in another window answers", async () => {
    vi.useFakeTimers();
    const mock = createChromeMock({ windowId: 8 });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    // The answer of a panel in another window is ignored, so the worker waits
    // for the query to time out and must fail closed.
    await vi.advanceTimersByTimeAsync(3_000);

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
  });

  it("fails closed when no panel answers at all", async () => {
    vi.useFakeTimers();
    const mock = createChromeMock({ windowId: undefined });
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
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

describe("stale pending payloads", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setPrivateModeActive(false);
  });

  it("schedules the purge alarm as soon as the worker starts", async () => {
    const mock = createChromeMock();

    await loadBackground(mock.chrome);

    // An unpacked reload clears the alarms without firing `onInstalled`, so
    // the worker has to create the alarm itself.
    expect(mock.createdAlarms).toContain(STALE_PENDING_ALARM);
  });

  it("purges a payload that went stale even without an open panel", async () => {
    const mock = createChromeMock();
    mock.session.set(PENDING_STORAGE_KEY, {
      type: "text",
      text: "old claim",
      ts: Date.now() - 10 * 60 * 1000,
    });

    await loadBackground(mock.chrome);

    mock.fireAlarm(STALE_PENDING_ALARM);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
  });

  it("keeps a payload that is still fresh", async () => {
    const mock = createChromeMock();
    mock.session.set(PENDING_STORAGE_KEY, {
      type: "text",
      text: "fresh claim",
      ts: Date.now(),
    });

    await loadBackground(mock.chrome);

    mock.fireAlarm(STALE_PENDING_ALARM);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(true);
  });

  it("purges a stale payload when the browser starts", async () => {
    const mock = createChromeMock();
    mock.session.set(PENDING_STORAGE_KEY, {
      type: "text",
      text: "old claim",
      ts: Date.now() - 10 * 60 * 1000,
    });

    await loadBackground(mock.chrome);

    mock.fireStartup();
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
  });
});
