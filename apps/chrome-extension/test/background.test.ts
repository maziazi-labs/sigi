import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PENDING_STORAGE_KEY,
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
  sidePanel: { open: (options: unknown) => Promise<void> };
}

function createChromeMock(options: { privateModeActive?: boolean } = {}): {
  chrome: ChromeMock;
  session: Map<string, unknown>;
  setCalls: Record<string, unknown>[];
  openCalls: unknown[];
  fireContextMenu: (info: unknown, tab: unknown) => void;
} {
  const session = new Map<string, unknown>();
  const setCalls: Record<string, unknown>[] = [];
  const openCalls: unknown[] = [];
  let contextMenuListener: (info: unknown, tab: unknown) => void = () => undefined;

  const chrome: ChromeMock = {
    runtime: {
      onInstalled: { addListener: () => undefined },
      onStartup: { addListener: () => undefined },
      onMessage: { addListener: () => undefined },
      // Simulates the Side Panel answering the private-mode query.
      sendMessage: async (message: unknown) => {
        const type = (message as { type?: unknown })?.type;
        if (type === PRIVATE_MODE_QUERY_MESSAGE) {
          return { privateModeActive: options.privateModeActive === true };
        }
        return undefined;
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

    const queries: unknown[] = [];
    const original = mock.chrome.runtime.sendMessage;
    mock.chrome.runtime.sendMessage = async (message: unknown) => {
      queries.push(message);
      return original(message);
    };

    mock.fireContextMenu(SELECTION_CLICK, TAB);
    await flush();

    // A restarted worker has no cached state, so it must consult the panel.
    expect(queries).toContainEqual({ type: PRIVATE_MODE_QUERY_MESSAGE });
  });

  it("opens the side panel without awaiting before the gesture", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu(SELECTION_CLICK, TAB);

    // The open call must be dispatched synchronously inside the listener.
    expect(mock.openCalls).toEqual([{ tabId: 42 }]);
  });

  it("stages the image source for the image context menu", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu(IMAGE_CLICK, TAB);

    // The panel must open inside the gesture, before anything is awaited.
    expect(mock.openCalls).toEqual([{ tabId: 42 }]);

    await flush();

    expect(mock.session.get(PENDING_STORAGE_KEY)).toMatchObject({
      type: "image",
      media_url: "https://cdn.example.com/photo.png",
    });
  });

  it("stages the link target for the link context menu", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu(LINK_CLICK, TAB);

    // The panel must open inside the gesture, before anything is awaited.
    expect(mock.openCalls).toEqual([{ tabId: 42 }]);

    await flush();

    expect(mock.session.get(PENDING_STORAGE_KEY)).toMatchObject({
      type: "url",
      url: "https://news.example.com/article",
    });
  });

  it("stages nothing for an unknown context menu item", async () => {
    const mock = createChromeMock();
    await loadBackground(mock.chrome);

    mock.fireContextMenu({ menuItemId: "some-other-extension-item" }, TAB);
    await flush();

    expect(mock.session.has(PENDING_STORAGE_KEY)).toBe(false);
    expect(mock.openCalls).toEqual([]);
  });
});
