import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PENDING_STORAGE_KEY,
  PRIVATE_MODE_STATE_MESSAGE,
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
  sidePanel: { open: (options: unknown) => Promise<void> };
}

function createChromeMock(): {
  chrome: ChromeMock;
  session: Map<string, unknown>;
  setCalls: Record<string, unknown>[];
  openCalls: unknown[];
  fireContextMenu: (info: unknown, tab: unknown) => void;
  sendToWorker: (message: unknown) => void;
} {
  const session = new Map<string, unknown>();
  const setCalls: Record<string, unknown>[] = [];
  const openCalls: unknown[] = [];
  let contextMenuListener: (info: unknown, tab: unknown) => void = () => undefined;
  let messageListener:
    | ((
        message: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (response: unknown) => void
      ) => boolean)
    | undefined;

  const chrome: ChromeMock = {
    runtime: {
      onInstalled: { addListener: () => undefined },
      onStartup: { addListener: () => undefined },
      onMessage: {
        addListener: (fn) => {
          messageListener = fn;
        },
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
    fireContextMenu: (info, tab) => contextMenuListener(info, tab),
    sendToWorker: (message) => {
      messageListener?.(message, {} as chrome.runtime.MessageSender, () => undefined);
    },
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

const TAB = { id: 42 };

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

  it("stages nothing while a panel runs in Mode Privat TEE", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.sendToWorker({
      type: PRIVATE_MODE_STATE_MESSAGE,
      active: true,
      panelId: "panel-a",
    });

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
    expect(mock.setCalls.some((call) => PENDING_STORAGE_KEY in call)).toBe(
      false
    );
  });

  it("stages again once the private-mode panel closes", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.sendToWorker({
      type: PRIVATE_MODE_STATE_MESSAGE,
      active: true,
      panelId: "panel-a",
    });
    mock.sendToWorker({
      type: PRIVATE_MODE_STATE_MESSAGE,
      active: false,
      panelId: "panel-a",
    });

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(true);
  });

  it("keeps panels independent when one closes", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.sendToWorker({
      type: PRIVATE_MODE_STATE_MESSAGE,
      active: true,
      panelId: "panel-a",
    });
    mock.sendToWorker({
      type: PRIVATE_MODE_STATE_MESSAGE,
      active: false,
      panelId: "panel-b",
    });

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
  });

  it("opens the side panel without awaiting before the gesture", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);

    // The open call must be dispatched synchronously inside the listener.
    expect(mock.openCalls).toEqual([{ tabId: 42 }]);
  });
});
