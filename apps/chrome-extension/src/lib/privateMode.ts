import { PRIVATE_MODE_QUERY_MESSAGE } from "./constants.js";

/**
 * Mode Privat TEE state that the service worker can trust.
 *
 * The toggle lives in the Side Panel, so the worker has to ask the panel
 * whether it is on before it stages a context-menu payload. Two properties
 * matter for that exchange:
 *
 *  1. **No render lag.** A right-click that happens in the same tick as the
 *     user enabling private mode must be answered with the *new* state, not the
 *     previous one. A `useEffect` that mirrors React state into a ref is one
 *     render behind, which is exactly the window this module removes: the
 *     value is written synchronously and read back immediately.
 *  2. **Tab scope.** Every open panel registers a listener, and the first
 *     response wins. A panel that belongs to another tab must therefore stay
 *     silent instead of answering for a tab it does not own.
 */

/** A memory-only toggle with no render-cycle lag. */
export interface PrivateModeToggle {
  /** The current state, readable in the same tick it was written. */
  read(): boolean;
  /** Writes the new state immediately. */
  write(next: boolean): void;
}

/**
 * Creates a memory-only private-mode toggle.
 *
 * Nothing is written to `chrome.storage.*`: the toggle must leave no trace on
 * disk (issue #10).
 */
export function createPrivateModeToggle(initial = false): PrivateModeToggle {
  let active = initial;
  return {
    read: () => active,
    write: (next: boolean) => {
      active = next;
    },
  };
}

/** The answer a Side Panel sends back to the service worker. */
export interface PrivateModeQueryAnswer {
  /** Whether Mode Privat TEE is on in the panel that answers. */
  privateModeActive: boolean;
  /** The tab the answer speaks for, so the worker can verify the scope. */
  tabId: number;
}

/**
 * Whether `message` is a private-mode query.
 *
 * The check is cheap and synchronous so the panel can ignore unrelated
 * messages without asking Chrome for the active tab.
 */
export function isPrivateModeQuery(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  return (message as { type?: unknown }).type === PRIVATE_MODE_QUERY_MESSAGE;
}

/**
 * Builds the answer this panel gives for a private-mode query.
 *
 * Returns `null` when the panel must stay silent:
 *
 *  - the message is not a private-mode query,
 *  - the panel's own tab is unknown, or
 *  - the query asks about another tab.
 *
 * The last case is the cross-tab leak: every open panel receives the query and
 * the first response wins, so a panel of another tab must not answer — it would
 * hand its own toggle state to the worker for a tab it knows nothing about.
 *
 * The answer repeats the tab id, so the worker can verify that the response
 * really came from the panel it asked.
 */
export function answerPrivateModeQuery(
  message: unknown,
  panelTabId: number | null,
  isPrivateModeActive: boolean
): PrivateModeQueryAnswer | null {
  if (!isPrivateModeQuery(message)) return null;

  const requestedTabId = (message as { tabId?: unknown }).tabId;
  if (panelTabId === null || panelTabId !== requestedTabId) return null;

  return { privateModeActive: isPrivateModeActive, tabId: panelTabId };
}

/**
 * The tab a Side Panel instance belongs to.
 *
 * The panel is rendered next to the tab it was opened for, and the active tab
 * of the panel's own window is that tab. When it cannot be determined the
 * panel answers nothing, which makes the worker fail closed rather than stage
 * a payload on a guess.
 */
export async function resolvePanelTabId(): Promise<number | null> {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tabs[0]?.id;
    return typeof tabId === "number" ? tabId : null;
  } catch {
    return null;
  }
}
