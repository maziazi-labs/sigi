import { afterEach, describe, expect, it } from "vitest";
import {
  PRIVATE_MODE_ANSWER_MESSAGE,
  PRIVATE_MODE_QUERY_MESSAGE,
} from "../src/lib/constants.js";
import type { PrivateModeQuery } from "../src/lib/privateModeProtocol.js";
import { respondToPrivateModeQuery } from "../src/sidepanel/privateModeResponder.js";
import {
  isPrivateModeActive,
  setPrivateModeActive,
} from "../src/sidepanel/privateModeState.js";

const QUERY: PrivateModeQuery = {
  type: PRIVATE_MODE_QUERY_MESSAGE,
  requestId: "request-1",
  tabId: 42,
  windowId: 7,
};

interface Deps {
  windowId: number | undefined;
  servedTabId: number | undefined;
  sent: unknown[];
}

function createDeps(overrides: Partial<Deps> = {}): Deps {
  const deps: Deps = {
    windowId: 7,
    servedTabId: 42,
    sent: [],
    ...overrides,
  };
  return deps;
}

/** The dependency shape the responder expects. */
function toResponderDeps(deps: Deps) {
  return {
    windowId: deps.windowId,
    servedTabId: async () => deps.servedTabId,
    send: async (message: unknown) => {
      deps.sent.push(message);
    },
  };
}

describe("private-mode responder", () => {
  afterEach(() => {
    setPrivateModeActive(false);
  });

  it("answers for the tab the panel serves", async () => {
    const deps = createDeps();

    const answered = await respondToPrivateModeQuery(QUERY, toResponderDeps(deps));

    expect(answered).toBe(true);
    expect(deps.sent).toEqual([
      {
        type: PRIVATE_MODE_ANSWER_MESSAGE,
        requestId: "request-1",
        tabId: 42,
        windowId: 7,
        privateModeActive: false,
      },
    ]);
  });

  it("stays silent for a panel that serves another tab", async () => {
    const deps = createDeps({ servedTabId: 99 });

    const answered = await respondToPrivateModeQuery(QUERY, toResponderDeps(deps));

    expect(answered).toBe(false);
    expect(deps.sent).toEqual([]);
  });

  it("stays silent for a panel in another window", async () => {
    const deps = createDeps({ windowId: 8 });

    const answered = await respondToPrivateModeQuery(QUERY, toResponderDeps(deps));

    expect(answered).toBe(false);
    expect(deps.sent).toEqual([]);
  });

  it("stays silent while the panel does not know its window yet", async () => {
    const deps = createDeps({ windowId: undefined });

    const answered = await respondToPrivateModeQuery(QUERY, toResponderDeps(deps));

    expect(answered).toBe(false);
    expect(deps.sent).toEqual([]);
  });

  it("answers with the toggle value of the current tick", async () => {
    const deps = createDeps();

    // The user enables private mode; the value is recorded synchronously,
    // without waiting for a render.
    setPrivateModeActive(true);
    expect(isPrivateModeActive()).toBe(true);

    await respondToPrivateModeQuery(QUERY, toResponderDeps(deps));

    expect(deps.sent).toEqual([
      {
        type: PRIVATE_MODE_ANSWER_MESSAGE,
        requestId: "request-1",
        tabId: 42,
        windowId: 7,
        privateModeActive: true,
      },
    ]);
  });
});
