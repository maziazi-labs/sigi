import { describe, expect, it } from "vitest";
import {
  PENDING_DECLINED_MESSAGE,
  PRIVATE_MODE_ANSWER_MESSAGE,
  PRIVATE_MODE_QUERY_MESSAGE,
} from "../src/lib/constants.js";
import {
  isPendingDeclined,
  isPrivateModeAnswer,
  isPrivateModeAnswerFor,
  isPrivateModeQuery,
  type PrivateModeAnswer,
} from "../src/lib/privateModeProtocol.js";

const QUERY = {
  type: PRIVATE_MODE_QUERY_MESSAGE,
  requestId: "request-1",
  tabId: 42,
  windowId: 7,
};

const ANSWER: PrivateModeAnswer = {
  type: PRIVATE_MODE_ANSWER_MESSAGE,
  requestId: "request-1",
  tabId: 42,
  windowId: 7,
  privateModeActive: true,
};

describe("private-mode protocol", () => {
  it("recognises a query", () => {
    expect(isPrivateModeQuery(QUERY)).toBe(true);
  });

  it("rejects a query that misses the tab scope", () => {
    expect(isPrivateModeQuery({ type: PRIVATE_MODE_QUERY_MESSAGE })).toBe(false);
    expect(
      isPrivateModeQuery({ ...QUERY, tabId: "42" as unknown as number })
    ).toBe(false);
    expect(isPrivateModeQuery(null)).toBe(false);
    expect(isPrivateModeQuery(ANSWER)).toBe(false);
  });

  it("recognises an answer", () => {
    expect(isPrivateModeAnswer(ANSWER)).toBe(true);
    expect(
      isPrivateModeAnswer({ ...ANSWER, privateModeActive: "yes" })
    ).toBe(false);
  });

  it("recognises a decline", () => {
    expect(
      isPendingDeclined({
        type: PENDING_DECLINED_MESSAGE,
        requestId: "request-1",
        tabId: 42,
        windowId: 7,
        reason: "private-mode",
      })
    ).toBe(true);
    expect(
      isPendingDeclined({
        type: PENDING_DECLINED_MESSAGE,
        requestId: "request-1",
        tabId: 42,
        windowId: 7,
        reason: "other",
      })
    ).toBe(false);
  });

  it("accepts only the answer to the question that was asked", () => {
    expect(isPrivateModeAnswerFor(ANSWER, QUERY)).toBe(true);
    expect(isPrivateModeAnswerFor(ANSWER, { ...QUERY, requestId: "other" })).toBe(
      false
    );
    expect(isPrivateModeAnswerFor(ANSWER, { ...QUERY, tabId: 99 })).toBe(false);
    expect(isPrivateModeAnswerFor(ANSWER, { ...QUERY, windowId: 8 })).toBe(false);
  });
});
