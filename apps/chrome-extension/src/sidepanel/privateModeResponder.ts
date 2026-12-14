import { PRIVATE_MODE_ANSWER_MESSAGE } from "../lib/constants.js";
import type { PrivateModeQuery } from "../lib/privateModeProtocol.js";
import { isPrivateModeActive } from "./privateModeState.js";

/** Everything the responder needs, injected so it can be unit tested. */
export interface ResponderDeps {
  /**
   * The window this panel belongs to.
   *
   * It is captured when the panel document is created — the panel is created
   * for the window that was active at that moment — and stays correct even
   * when the user focuses another window afterwards.
   */
  windowId: number | undefined;

  /** The tab this panel currently shows: the active tab of its window. */
  servedTabId: () => Promise<number | undefined>;

  /** Sends the answer back to the service worker. */
  send: (message: unknown) => Promise<unknown>;
}

/**
 * Answers the service worker's private-mode query — but only for the tab this
 * panel serves.
 *
 * A panel that belongs to another window or shows another tab stays silent:
 * its toggle says nothing about the tab the user acted in, and answering for
 * it would let a panel with a different toggle decide whether a payload may
 * be written to browser storage.
 *
 * Returns whether an answer was sent.
 */
export async function respondToPrivateModeQuery(
  query: PrivateModeQuery,
  deps: ResponderDeps
): Promise<boolean> {
  if (deps.windowId === undefined) return false;
  if (query.windowId !== deps.windowId) return false;

  const servedTabId = await deps.servedTabId();
  if (servedTabId === undefined || servedTabId !== query.tabId) return false;

  await deps.send({
    type: PRIVATE_MODE_ANSWER_MESSAGE,
    requestId: query.requestId,
    tabId: query.tabId,
    windowId: query.windowId,
    privateModeActive: isPrivateModeActive(),
  });

  return true;
}
