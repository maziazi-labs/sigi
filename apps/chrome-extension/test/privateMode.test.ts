import { describe, expect, it, vi } from "vitest";
import { PRIVATE_MODE_QUERY_MESSAGE } from "../src/lib/constants.js";
import {
  answerPrivateModeQuery,
  createPrivateModeToggle,
  isPrivateModeQuery,
  resolvePanelTabId,
} from "../src/lib/privateMode.js";

describe("private-mode toggle", () => {
  it("is readable in the same tick it was written", () => {
    const toggle = createPrivateModeToggle();
    expect(toggle.read()).toBe(false);

    toggle.write(true);
    // No render, no effect, no await: the new state is visible immediately.
    expect(toggle.read()).toBe(true);

    toggle.write(false);
    expect(toggle.read()).toBe(false);
  });

  it("starts from the given state", () => {
    expect(createPrivateModeToggle(true).read()).toBe(true);
  });
});

describe("private-mode query", () => {
  it("recognises only a private-mode query", () => {
    expect(
      isPrivateModeQuery({ type: PRIVATE_MODE_QUERY_MESSAGE, tabId: 7 })
    ).toBe(true);
    expect(isPrivateModeQuery({ type: "sigi:something-else" })).toBe(false);
    expect(isPrivateModeQuery(null)).toBe(false);
    expect(isPrivateModeQuery("sigi:private-mode-query")).toBe(false);
  });

  it("answers for its own tab with the current toggle state", () => {
    const toggle = createPrivateModeToggle();
    const message = { type: PRIVATE_MODE_QUERY_MESSAGE, tabId: 7 };

    expect(answerPrivateModeQuery(message, 7, toggle.read())).toEqual({
      privateModeActive: false,
      tabId: 7,
    });

    // The same tick as enabling private mode: the new state is answered.
    toggle.write(true);
    expect(answerPrivateModeQuery(message, 7, toggle.read())).toEqual({
      privateModeActive: true,
      tabId: 7,
    });
  });

  it("stays silent for a query about another tab", () => {
    const message = { type: PRIVATE_MODE_QUERY_MESSAGE, tabId: 8 };
    expect(answerPrivateModeQuery(message, 7, false)).toBeNull();
  });

  it("stays silent when its own tab is unknown", () => {
    const message = { type: PRIVATE_MODE_QUERY_MESSAGE, tabId: 7 };
    expect(answerPrivateModeQuery(message, null, false)).toBeNull();
  });

  it("stays silent for a message that is not a query", () => {
    expect(answerPrivateModeQuery({ type: "other" }, 7, false)).toBeNull();
  });
});

describe("panel tab resolution", () => {
  it("returns the active tab of the panel's own window", async () => {
    const query = vi.fn().mockResolvedValue([{ id: 7 }]);
    (globalThis as unknown as { chrome: unknown }).chrome = {
      tabs: { query },
    };

    await expect(resolvePanelTabId()).resolves.toBe(7);
    expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  });

  it("returns null when the tab cannot be determined", async () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      tabs: { query: vi.fn().mockResolvedValue([]) },
    };
    await expect(resolvePanelTabId()).resolves.toBeNull();
  });

  it("returns null instead of throwing when the query fails", async () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      tabs: {
        query: vi.fn().mockRejectedValue(new Error("no tabs permission")),
      },
    };
    await expect(resolvePanelTabId()).resolves.toBeNull();
  });
});
