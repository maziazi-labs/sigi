import {
  PENDING_DECLINED_MESSAGE,
  PRIVATE_MODE_ANSWER_MESSAGE,
  PRIVATE_MODE_QUERY_MESSAGE,
} from "./constants.js";

/**
 * The worker's question: "is Mode Privat TEE on for this tab?".
 *
 * The query is scoped to the tab and window the user acted in, and carries a
 * `requestId` so the worker can match the answer to its own question instead
 * of accepting whichever panel responds first.
 */
export interface PrivateModeQuery {
  type: typeof PRIVATE_MODE_QUERY_MESSAGE;
  requestId: string;
  tabId: number;
  windowId: number;
}

/** The panel's answer, valid only for the tab the panel serves. */
export interface PrivateModeAnswer {
  type: typeof PRIVATE_MODE_ANSWER_MESSAGE;
  requestId: string;
  tabId: number;
  windowId: number;
  privateModeActive: boolean;
}

/** Why the worker refused to stage a context-menu payload. */
export type PendingDeclineReason = "private-mode";

/** The worker tells the panel that a context-menu payload was not staged. */
export interface PendingDeclined {
  type: typeof PENDING_DECLINED_MESSAGE;
  requestId: string;
  tabId: number;
  windowId: number;
  reason: PendingDeclineReason;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Every message of the protocol names its request, its tab and its window. */
function hasTabScope(
  value: Record<string, unknown>,
  type: string
): value is Record<string, unknown> & {
  requestId: string;
  tabId: number;
  windowId: number;
} {
  return (
    value.type === type &&
    typeof value.requestId === "string" &&
    typeof value.tabId === "number" &&
    typeof value.windowId === "number"
  );
}

export function isPrivateModeQuery(value: unknown): value is PrivateModeQuery {
  return isRecord(value) && hasTabScope(value, PRIVATE_MODE_QUERY_MESSAGE);
}

export function isPrivateModeAnswer(value: unknown): value is PrivateModeAnswer {
  return (
    isRecord(value) &&
    hasTabScope(value, PRIVATE_MODE_ANSWER_MESSAGE) &&
    typeof value.privateModeActive === "boolean"
  );
}

export function isPendingDeclined(value: unknown): value is PendingDeclined {
  return (
    isRecord(value) &&
    hasTabScope(value, PENDING_DECLINED_MESSAGE) &&
    value.reason === "private-mode"
  );
}

/**
 * Tells whether an answer belongs to the question that was asked.
 *
 * Both the `requestId` and the tab have to match: the request id rules out an
 * answer to an older question, the tab rules out a panel that serves a
 * different tab — a panel whose toggle differs must never speak for the tab
 * the user acted in.
 */
export function isPrivateModeAnswerFor(
  answer: PrivateModeAnswer,
  query: Pick<PrivateModeQuery, "requestId" | "tabId" | "windowId">
): boolean {
  return (
    answer.requestId === query.requestId &&
    answer.tabId === query.tabId &&
    answer.windowId === query.windowId
  );
}
