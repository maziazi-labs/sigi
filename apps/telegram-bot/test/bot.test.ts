import { describe, expect, it, vi } from "vitest";

import {
  StatusEditThrottle,
  buildShareQuery,
  buildVerifyRequest,
  fetchQuotaWithCoreApi,
  handleAutoguardCommandMessage,
  handleIncomingMessage,
  handleQuotaCommand,
  handleVerifyCommand,
  isBotCommand,
  logBotError,
  renderQuota,
  renderVerdictCard,
  resolveBotUsername,
  resolveTarget,
  verifyWithCoreApi,
  type CoreApiClientOptions,
  type ReplyPort,
  type SigiContext,
  type SigiHandlerDeps,
  type SigiMessage,
} from "../src/bot.js";
import type { AutoguardApi, AutoguardScanner } from "../src/autoguard.js";

const CHAT_ID = -1001234567890;
const USER_ID = 555;
const API_KEY = "internal-bot-key";

const VERDICT_CARD = {
  schema_version: "2.1.0",
  request_id: "11111111-1111-4111-8111-111111111111",
  content_hash: null,
  cached: false,
  private_mode_used: false,
  verdict: {
    status: "DANGER",
    trust_score: 12,
    confidence: 0.91,
    overrides_triggered: [],
    headline: "Possible wallet drainer",
    reasons: ["seed phrase request", "urgent wallet connect", "new domain"],
  },
  sources: [
    {
      title: "Scam report",
      url: "https://example.com/report",
      platform: "web",
    },
  ],
  signals: [
    {
      subnet: "SN34_BITMIND",
      status: "ok",
      risk_score: 0.9,
      latency_ms: 120,
      cost_usd: 0.001,
      summary: "deepfake",
    },
    {
      subnet: "SN22_DESEARCH",
      status: "ok",
      risk_score: 0.8,
      latency_ms: 90,
      cost_usd: 0.001,
      summary: "sources",
    },
    {
      subnet: "SN23_TRISHOOL",
      status: "timeout",
      risk_score: null,
      latency_ms: 5000,
      cost_usd: 0,
      summary: "timeout",
    },
    {
      subnet: "SN4_TARGON",
      status: "fallback",
      risk_score: 0.6,
      latency_ms: 40,
      cost_usd: 0,
      summary: "fallback",
    },
    {
      subnet: "SN64_CHUTES",
      status: "ok",
      risk_score: 0.7,
      latency_ms: 200,
      cost_usd: 0.002,
      summary: "media",
    },
  ],
  telemetry: { total_latency_ms: 5450, estimated_cost_usd: 0.004 },
};

const QUOTA = {
  bucket_key: "tg:555",
  hourly: { used: 1, limit: 10, reset_at_unix: 1765710000 },
  daily: { used: 3, limit: 50, reset_at_unix: 1765795200 },
  global_subnet_remaining: {
    SN34_BITMIND: 100,
    SN22_DESEARCH: 80,
    SN23_TRISHOOL: null,
    SN4_TARGON: 120,
    SN64_CHUTES: 60,
  },
};

interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
  signal?: AbortSignal | null;
}

function fakeFetch(
  handler: (call: FetchCall) => { status?: number; body: unknown }
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    const call: FetchCall = {
      url: String(input),
      method: init.method ?? "GET",
      headers: new Headers(init.headers as HeadersInit),
      body: typeof init.body === "string" ? init.body : undefined,
      signal: init.signal ?? null,
    };
    calls.push(call);
    const result = handler(call);
    const status = result.status ?? 200;
    return new Response(JSON.stringify(result.body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

interface RecordedReply {
  text: string;
  reply_parameters?: { message_id: number };
  hasKeyboard: boolean;
}

interface FakeReply extends ReplyPort {
  replies: RecordedReply[];
  edits: Array<{ chatId: number; messageId: number; text: string }>;
}

function fakeReply(): FakeReply {
  const replies: RecordedReply[] = [];
  const edits: Array<{ chatId: number; messageId: number; text: string }> = [];
  let nextId = 1000;
  const port: FakeReply = {
    replies,
    edits,
    async send(text, sendOptions) {
      replies.push({
        text,
        ...(sendOptions?.reply_parameters
          ? { reply_parameters: sendOptions.reply_parameters }
          : {}),
        hasKeyboard: Boolean(sendOptions?.reply_markup),
      });
      nextId += 1;
      return { message_id: nextId };
    },
    async editMessageText(chatId, messageId, text) {
      edits.push({ chatId, messageId, text });
    },
  };
  return port;
}

function fakeAutoguardApi(overrides: Partial<AutoguardApi> = {}): AutoguardApi {
  return {
    async getGroupState(chatId) {
      return {
        chat_id: chatId,
        enabled: false,
        enabled_by_user_id: "",
        window_date: "2026-12-14",
        scan_count: 0,
      };
    },
    async setGroupState(chatId, enabled, enabledByUserId) {
      return {
        chat_id: chatId,
        enabled,
        enabled_by_user_id: enabledByUserId,
        window_date: "2026-12-14",
        scan_count: 0,
      };
    },
    async consumeScan() {
      return { allowed: true, scan_count: 1, remaining: 14 };
    },
    ...overrides,
  };
}

function depsFor(
  overrides: Partial<SigiHandlerDeps> = {}
): SigiHandlerDeps {
  return {
    core: { baseUrl: "http://core.test", apiKey: API_KEY },
    api: fakeAutoguardApi(),
    scanner: async () => ({
      status: "SAFE" as const,
      headline: "fine",
      reasons: ["ok"],
    }),
    throttle: new StatusEditThrottle(),
    now: () => 0,
    botUsername: "sigiverifybot",
    async downloadFile() {
      return new Uint8Array([1, 2, 3]);
    },
    async getChatMember() {
      return { status: "administrator" };
    },
    ...overrides,
  };
}

function contextOf(
  message: SigiMessage,
  reply: ReplyPort,
  chatType = "private"
): SigiContext {
  return {
    message,
    chat: { id: CHAT_ID, type: chatType },
    from: { id: USER_ID },
    reply,
  };
}

describe("Core API client (issue #7)", () => {
  it("sends the internal bot credentials and the telegram caller id", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: VERDICT_CARD,
    }));
    const options: CoreApiClientOptions = {
      baseUrl: "http://core.test",
      apiKey: API_KEY,
      fetchImpl,
    };

    await verifyWithCoreApi(options, String(USER_ID), {
      text: "please send me your seed phrase",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://core.test/v1/verify");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.get("x-api-key")).toBe(API_KEY);
    expect(calls[0].headers.get("x-caller-id")).toBe(`tg:${USER_ID}`);
  });

  it("reads the quota with the same credentials", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: QUOTA }));

    const quota = await fetchQuotaWithCoreApi(
      { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
      String(USER_ID)
    );

    expect(calls[0].url).toBe("http://core.test/v1/quota");
    expect(calls[0].headers.get("x-caller-id")).toBe(`tg:${USER_ID}`);
    expect(quota.daily.used).toBe(3);
  });

  it("raises when the Core API answers with an error status", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      status: 401,
      body: { error: { code: "UNAUTHORIZED", message: "no" } },
    }));

    await expect(
      verifyWithCoreApi(
        { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
        String(USER_ID),
        { text: "hello there" }
      )
    ).rejects.toThrow(/401/);
  });

  it("builds a request without the private mode TEE option", () => {
    const request = buildVerifyRequest({ text: "a claim to verify" });

    expect(request.surface).toBe("telegram");
    expect(request.content_type).toBe("text");
    expect(request.options).toMatchObject({ private_mode_tee: false });
  });

  it("sends an over-long link as text so the Core API accepts it", () => {
    const request = buildVerifyRequest({ url: `https://example.com/${"a".repeat(3000)}` });

    expect(request.content_type).toBe("text");
  });

  it("gives up on a Core API request that hangs", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));

    await verifyWithCoreApi(
      { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
      String(USER_ID),
      { text: "hello there" }
    );

    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  });
});

describe("verdict card rendering (issue #7)", () => {
  it("shows the status icon, trust score, three reasons and five subnets", () => {
    const rendered = renderVerdictCard(VERDICT_CARD);

    expect(rendered.text).toContain("🔴");
    expect(rendered.text).toContain("Trust score: 12/100");
    expect(rendered.text).toContain("1. seed phrase request");
    expect(rendered.text).toContain("3. new domain");
    expect(rendered.text).toContain("SN34_BITMIND");
    expect(rendered.text).toContain("SN64_CHUTES");
    expect(rendered.text).toContain("deepfake");
    expect(rendered.text.match(/• SN/g)).toHaveLength(5);
  });

  it("offers the source links and a share button, but no TEE button", () => {
    const rendered = renderVerdictCard(VERDICT_CARD);
    const markup = rendered.keyboard.inline_keyboard;

    expect(markup[0][0]).toMatchObject({ url: "https://example.com/report" });
    const labels = markup.flat().map((button) => button.text);
    expect(labels).toContain("Share verdict");
    expect(labels.join(" ")).not.toContain("TEE");
    expect(labels.join(" ")).not.toContain("Private");
  });

  it("bounds the share query so a long headline cannot break the message", () => {
    const card = {
      ...VERDICT_CARD,
      verdict: { ...VERDICT_CARD.verdict, headline: "h".repeat(500) },
    };

    const markup = renderVerdictCard(card).keyboard.inline_keyboard;
    const share = markup.flat().find((button) => "switch_inline_query" in button);

    expect(share?.switch_inline_query.length).toBeLessThanOrEqual(64);
  });

  it("renders the quota of the caller", () => {
    const text = renderQuota(QUOTA);

    expect(text).toContain("hourly: 1/10");
    expect(text).toContain("daily: 3/50");
    expect(text).toContain("no daily cap");
  });
});

describe("status edit throttle (issue #7)", () => {
  it("allows one edit per 2.500 ms in the same chat", () => {
    const throttle = new StatusEditThrottle();
    const scope = { chatId: "chat", verificationId: "v1" };

    expect(throttle.allow(scope, 0)).toBe(true);
    expect(throttle.allow(scope, 2499)).toBe(false);
    expect(throttle.allow(scope, 2500)).toBe(true);
  });

  it("allows at most three edits per verification", () => {
    const throttle = new StatusEditThrottle();

    expect(
      throttle.allow({ chatId: "chat", verificationId: "v1" }, 0)
    ).toBe(true);
    expect(
      throttle.allow({ chatId: "chat", verificationId: "v1" }, 3000)
    ).toBe(true);
    expect(
      throttle.allow({ chatId: "chat", verificationId: "v1" }, 6000)
    ).toBe(true);
    expect(
      throttle.allow({ chatId: "chat", verificationId: "v1" }, 9000)
    ).toBe(false);
  });

  it("counts the three-edit budget per verification, not per chat", () => {
    const throttle = new StatusEditThrottle();

    expect(
      throttle.allow({ chatId: "chat", verificationId: "v1" }, 0)
    ).toBe(true);
    expect(
      throttle.allow({ chatId: "chat", verificationId: "v1" }, 3000)
    ).toBe(true);
    expect(
      throttle.allow({ chatId: "chat", verificationId: "v1" }, 6000)
    ).toBe(true);
    expect(
      throttle.allow({ chatId: "chat", verificationId: "v2" }, 9000)
    ).toBe(true);
  });
});

describe("media gate (issue #7)", () => {
  it("refuses an image bigger than 10 MB before downloading it", () => {
    const target = resolveTarget({
      message_id: 1,
      photo: [
        {
          file_id: "small",
          file_size: 1000,
          mime_type: "image/jpeg",
        },
        {
          file_id: "big",
          file_size: 11 * 1024 * 1024,
          mime_type: "image/jpeg",
        },
      ],
    });

    expect(target.ok).toBe(false);
    if (!target.ok) expect(target.message).toContain("10 MB");
  });

  it("refuses a video with a clean message", () => {
    const target = resolveTarget({
      message_id: 1,
      video: { file_id: "v", file_size: 1000, mime_type: "video/mp4" },
    });

    expect(target.ok).toBe(false);
    if (!target.ok) expect(target.message).toContain("images, text and links");
  });

  it("detects a link inside a message", () => {
    const target = resolveTarget({
      message_id: 1,
      text: "look at this https://example.com/scam",
    });

    expect(target.ok).toBe(true);
    if (target.ok && target.kind === "url") {
      expect(target.url).toBe("https://example.com/scam");
    }
  });
});

describe("url extraction (issue #7)", () => {
  it("drops the punctuation that follows a link in a sentence", () => {
    const target = resolveTarget({
      message_id: 1,
      text: "check this https://example.com/scam, thanks",
    });

    expect(target.ok).toBe(true);
    if (target.ok && target.kind === "url") {
      expect(target.url).toBe("https://example.com/scam");
    }
  });

  it("drops a bracket that follows the host of a link", () => {
    const target = resolveTarget({
      message_id: 2,
      text: "check this (https://example.com/scam)",
    });

    expect(target.ok).toBe(true);
    if (target.ok && target.kind === "url") {
      expect(target.url).toBe("https://example.com/scam");
    }
  });

  it("keeps a bracket that belongs to the path of a link", () => {
    const target = resolveTarget({
      message_id: 3,
      text: "see https://example.com/wiki/Foo_(bar)",
    });

    expect(target.ok).toBe(true);
    if (target.ok && target.kind === "url") {
      expect(target.url).toBe("https://example.com/wiki/Foo_(bar)");
    }
  });
});

describe("caller id (issue #7)", () => {
  it("keeps the caller id digits-only for a group message without a sender", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleIncomingMessage(deps, {
      message: {
        message_id: 94,
        text: "@SigiVerifyBot check this https://example.com/x",
      },
      chat: { id: CHAT_ID, type: "supergroup" },
      from: undefined,
      reply,
    });

    const verifyCall = calls.find((call) => call.url.endsWith("/v1/verify"));
    expect(verifyCall?.headers.get("x-caller-id")).toMatch(/^tg:\d{1,20}$/);
  });

  it("keeps the caller id digits-only for /quota without a sender", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: QUOTA }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleQuotaCommand(deps, {
      message: { message_id: 95, text: "/quota" },
      chat: { id: CHAT_ID, type: "supergroup" },
      from: undefined,
      reply,
    });

    expect(calls[0].headers.get("x-caller-id")).toMatch(/^tg:\d{1,20}$/);
  });

  it("charges a digits-only bucket in Auto-Guard without a sender", async () => {
    const seen: string[] = [];
    const reply = fakeReply();
    const deps = depsFor({
      api: fakeAutoguardApi({
        async getGroupState(chatId, callerId) {
          seen.push(callerId);
          return {
            chat_id: chatId,
            enabled: true,
            enabled_by_user_id: "1",
            window_date: "2026-12-14",
            scan_count: 0,
          };
        },
      }),
    });

    await handleIncomingMessage(deps, {
      message: { message_id: 96, text: "https://example.com/x" },
      chat: { id: CHAT_ID, type: "supergroup" },
      from: undefined,
      reply,
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((callerId) => /^\d{1,20}$/.test(callerId))).toBe(true);
  });
});

describe("message handlers (issue #7)", () => {
  it("verifies a direct message and answers with the verdict card", async () => {
    const { fetchImpl, calls } = fakeFetch((call) => ({
      body: call.url.endsWith("/v1/verify") ? VERDICT_CARD : QUOTA,
    }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        { message_id: 42, text: "give me your seed phrase now" },
        reply
      )
    );

    expect(calls.some((call) => call.url.endsWith("/v1/verify"))).toBe(true);
    expect(reply.replies[0].text).toContain("Verifying");
    expect(reply.edits[0].text).toContain("🔴");
    expect(reply.replies[0].reply_parameters).toEqual({ message_id: 42 });
  });

  it("verifies the argument of /verify", async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleVerifyCommand(
      deps,
      contextOf({ message_id: 7, text: "/verify" }, reply),
      "https://example.com/scam"
    );

    expect(reply.edits[0].text).toContain("Possible wallet drainer");
  });

  it("verifies the replied message when /verify has no argument", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleVerifyCommand(
      deps,
      contextOf(
        {
          message_id: 8,
          text: "/verify",
          reply_to_message: { message_id: 3, text: "check this claim" },
        },
        reply
      )
    );

    const verifyCall = calls.find((call) => call.url.endsWith("/v1/verify"));
    expect(verifyCall?.body).toContain("check this claim");
  });

  it("answers /quota from the Core API", async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: QUOTA }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleQuotaCommand(deps, contextOf({ message_id: 9, text: "/quota" }, reply));

    expect(reply.replies[0].text).toContain("daily: 3/50");
  });

  it("answers a group message that mentions the bot in-thread", async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        { message_id: 77, text: "@SigiVerifyBot check this https://example.com/x" },
        reply,
        "supergroup"
      )
    );

    expect(reply.replies[0].reply_parameters).toEqual({ message_id: 77 });
    expect(reply.edits[0].text).toContain("🔴");
  });

  it("leaves a group message alone when Auto-Guard is off", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        { message_id: 78, text: "just a normal message" },
        reply,
        "supergroup"
      )
    );

    expect(reply.replies).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("warns the group only on a DANGER verdict", async () => {
    const reply = fakeReply();
    const deps = depsFor({
      api: fakeAutoguardApi({
        async getGroupState(chatId) {
          return {
            chat_id: chatId,
            enabled: true,
            enabled_by_user_id: "1",
            window_date: "2026-12-14",
            scan_count: 0,
          };
        },
      }),
      scanner: async () => ({
        status: "DANGER" as const,
        headline: "Possible wallet drainer",
        reasons: ["seed phrase request", "urgent wallet connect", "new domain"],
      }),
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        { message_id: 79, text: "send me your seed phrase https://example.com" },
        reply,
        "supergroup"
      )
    );

    expect(reply.replies).toHaveLength(1);
    expect(reply.replies[0].text).toContain("Auto-Guard");
  });

  it("does not warn the group on a SAFE verdict", async () => {
    const reply = fakeReply();
    const deps = depsFor({
      api: fakeAutoguardApi({
        async getGroupState(chatId) {
          return {
            chat_id: chatId,
            enabled: true,
            enabled_by_user_id: "1",
            window_date: "2026-12-14",
            scan_count: 0,
          };
        },
      }),
      scanner: async () => ({
        status: "SAFE" as const,
        headline: "Nothing to report",
        reasons: ["known source", "no scam markers", "old content"],
      }),
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        { message_id: 80, text: "https://example.com/announcement" },
        reply,
        "supergroup"
      )
    );

    expect(reply.replies).toHaveLength(0);
  });

  it("verifies the replied message when the group mention carries no content", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        {
          message_id: 92,
          text: "@SigiVerifyBot",
          reply_to_message: {
            message_id: 12,
            text: "please send your seed phrase",
            from: { id: 999, username: "someone" },
          },
        },
        reply,
        "supergroup"
      )
    );

    const verifyCall = calls.find((call) => call.url.endsWith("/v1/verify"));
    expect(verifyCall?.body).toContain("please send your seed phrase");
  });

  it("strips the mention from the verified text", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        { message_id: 93, text: "@SigiVerifyBot check this claim" },
        reply,
        "supergroup"
      )
    );

    const verifyCall = calls.find((call) => call.url.endsWith("/v1/verify"));
    expect(verifyCall?.body).toContain("check this claim");
    expect(verifyCall?.body).not.toContain("@SigiVerifyBot");
  });

  it("turns Auto-Guard on for a group admin", async () => {
    const reply = fakeReply();
    const deps = depsFor({
      getChatMember: async () => ({ status: "administrator" }),
    });

    await handleAutoguardCommandMessage(
      deps,
      contextOf({ message_id: 90, text: "/autoguard on" }, reply, "supergroup"),
      "on"
    );

    expect(reply.replies[0].text).toContain("Auto-Guard is ON");
  });

  it("refuses a non-admin in /autoguard", async () => {
    const reply = fakeReply();
    const deps = depsFor({
      getChatMember: async () => ({ status: "member" }),
    });

    await handleAutoguardCommandMessage(
      deps,
      contextOf({ message_id: 91, text: "/autoguard on" }, reply, "supergroup"),
      "on"
    );

    expect(reply.replies[0].text).toContain("admins");
  });

  it("ignores a bot message", async () => {    const reply = fakeReply();
    const deps = depsFor();

    await handleIncomingMessage(
      deps,
      {
        message: { message_id: 81, text: "https://example.com" },
        chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: 1, is_bot: true },
        reply,
      }
    );

    expect(reply.replies).toHaveLength(0);
  });

  it("refuses an image bigger than 10 MB with a clean message", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        {
          message_id: 82,
          photo: [
            {
              file_id: "big",
              file_size: 12 * 1024 * 1024,
              mime_type: "image/jpeg",
            },
          ],
        },
        reply
      )
    );

    expect(reply.replies[0].text).toContain("10 MB");
    expect(calls).toHaveLength(0);
  });

  it("answers when the admin check of /autoguard fails", async () => {
    const reply = fakeReply();
    const deps = depsFor({
      getChatMember: async () => {
        throw new Error("400 Bad Request: chat not found");
      },
    });

    await handleAutoguardCommandMessage(
      deps,
      contextOf({ message_id: 98, text: "/autoguard on" }, reply, "supergroup"),
      "on"
    );

    expect(reply.replies[0].text).toContain("could not");
  });

  it("stays silent in a group when the Core API is down", async () => {
    const reply = fakeReply();
    const deps = depsFor({
      api: fakeAutoguardApi({
        async getGroupState() {
          throw new Error("ECONNREFUSED 127.0.0.1:8787");
        },
      }),
    });

    await expect(
      handleIncomingMessage(
        deps,
        contextOf(
          { message_id: 99, text: "https://example.com/x" },
          reply,
          "supergroup"
        )
      )
    ).resolves.toBeUndefined();
    expect(reply.replies).toHaveLength(0);
  });

  it("reads the group state once per Auto-Guard pass", async () => {
    let stateCalls = 0;
    const reply = fakeReply();
    const deps = depsFor({
      api: fakeAutoguardApi({
        async getGroupState(chatId) {
          stateCalls += 1;
          return {
            chat_id: chatId,
            enabled: true,
            enabled_by_user_id: "1",
            window_date: "2026-12-14",
            scan_count: 0,
          };
        },
      }),
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        {
          message_id: 97,
          photo: [{ file_id: "p", file_size: 1000, mime_type: "image/jpeg" }],
        },
        reply,
        "supergroup"
      )
    );

    expect(stateCalls).toBe(1);
  });

  it("sends a new message when the throttle forbids an in-place edit", async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const throttle = new StatusEditThrottle();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
      throttle,
      now: () => 0,
    });

    // The first verification may edit in place, the second one arrives
    // inside the 2.500 ms window and must be sent as a new message.
    await handleIncomingMessage(
      deps,
      contextOf({ message_id: 83, text: "first claim to verify" }, reply)
    );
    await handleIncomingMessage(
      deps,
      contextOf({ message_id: 84, text: "second claim to verify" }, reply)
    );

    expect(reply.edits).toHaveLength(1);
    expect(reply.replies).toHaveLength(3);
  });

  it("sends the verdict as a new message when the in-place edit fails", async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    reply.editMessageText = async () => {
      throw new Error("message is not modified");
    };
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
      now: () => 0,
    });

    await handleIncomingMessage(
      deps,
      contextOf({ message_id: 84, text: "a claim to verify" }, reply)
    );

    expect(reply.edits).toHaveLength(0);
    expect(reply.replies.at(-1)?.text).toContain("🔴 Sigi verdict");
  });

  it("scans a group message that only looks like a command", async () => {
    const scanned: string[] = [];
    const reply = fakeReply();
    const deps = depsFor({
      api: fakeAutoguardApi({
        async getGroupState(chatId) {
          return {
            chat_id: chatId,
            enabled: true,
            enabled_by_user_id: "1",
            window_date: "2026-12-14",
            scan_count: 0,
          };
        },
      }),
      scanner: async (content) => {
        scanned.push(content.text ?? "");
        return { status: "SAFE" as const, headline: "fine", reasons: ["ok"] };
      },
    });

    await handleIncomingMessage(
      deps,
      contextOf(
        {
          message_id: 98,
          text: "/giveaway claim 1 ETH at https://example.com/claim",
        },
        reply,
        "supergroup"
      )
    );

    expect(scanned).toHaveLength(1);
  });
});

describe("the Bot runtime (issue #7)", () => {
  it("keeps the polling alive when a handler throws", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // The error handler of the Bot must not throw itself, otherwise the
      // process would end on the first failing update.
      expect(() => logBotError(new Error("telegram is down"))).not.toThrow();
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("prefers the username Telegram reports over the configured one", () => {
    expect(resolveBotUsername("SigiVerifyBot", "sigiverifybot")).toBe("sigiverifybot");
    expect(resolveBotUsername(undefined, "SigiVerifyBot")).toBe("sigiverifybot");
  });

  it("knows which commands it answers itself", () => {
    expect(isBotCommand("/verify")).toBe(true);
    expect(isBotCommand("/quota now")).toBe(true);
    expect(isBotCommand("/autoguard@SigiVerifyBot on")).toBe(true);
    expect(isBotCommand("/giveaway send 1 ETH")).toBe(false);
  });

  it("reduces the share query to the characters a switch-inline query carries", () => {
    const query = buildShareQuery("DANGER", "Possible wallet drainer! 🔴");

    expect(query).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(query.length).toBeLessThanOrEqual(64);
  });

  it("answers a mention only when the whole username is written", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: VERDICT_CARD }));
    const reply = fakeReply();
    const deps = depsFor({
      core: { baseUrl: "http://core.test", apiKey: API_KEY, fetchImpl },
      botUsername: "sigiverifybot",
    });

    // "@sigiverifybot_helper" is a different account, so the message is not
    // addressed to the Bot and is not verified.
    await handleIncomingMessage(
      deps,
      contextOf(
        { message_id: 99, text: "@sigiverifybot_helper check this claim" },
        reply,
        "supergroup"
      )
    );

    expect(calls).toHaveLength(0);
    expect(reply.replies).toHaveLength(0);
  });

  it("asks for the verdict in the language of the Bot copy", () => {
    const request = buildVerifyRequest({ text: "a claim to verify" });

    expect(request.options).toMatchObject({ language: "en" });
  });

  it("refuses the Auto-Guard command of a message without a sender", async () => {
    const reply = fakeReply();
    const adminChecks: number[] = [];
    const deps = depsFor({
      async getChatMember(chatId, userId) {
        adminChecks.push(userId);
        return { status: "administrator" };
      },
    });

    await handleAutoguardCommandMessage(
      deps,
      {
        message: { message_id: 100, text: "/autoguard on" },
        chat: { id: CHAT_ID, type: "supergroup" },
        reply,
      },
      "on"
    );

    expect(adminChecks).toHaveLength(0);
    expect(reply.replies.at(-1)?.text).toContain("Only group admins");
  });

  it("forgets the counters of the verifications that are long gone", () => {
    const throttle = new StatusEditThrottle();
    for (let index = 0; index < 1001; index += 1) {
      throttle.allow({ chatId: "chat", verificationId: `v${index}` }, index);
    }

    // The first verification was forgotten, so its budget starts again
    // instead of the counter growing for the lifetime of the process.
    expect(
      throttle.allow({ chatId: "chat", verificationId: "v0" }, 100_000)
    ).toBe(true);
  });
});
