import { describe, expect, it } from "vitest";

import {
  createAutoguardApi,
  createCoreApiScanner,
  decideEscalation,
  handleAutoguardCommand,
  parseAutoguardCommand,
  runAutoguardScan,
  type AutoguardApi,
  type AutoguardScanner,
  type TelegramChatMemberGate,
  type VerdictSummary,
} from "../src/autoguard.js";

const CHAT_ID = "-1001234567890";
const ADMIN_ID = "111";
const AUTHOR_ID = "222";

/** The Core API enforces 15 escalated scans per group per day. */
const DAILY_SCAN_LIMIT = 15;

interface FakeApi extends AutoguardApi {
  setCalls: Array<[string, boolean, string, string]>;
  consumeCalls: string[];
  state: { enabled: boolean };
  quota: { allowed: boolean; remaining: number };
}

function fakeApi(overrides: Partial<AutoguardApi> = {}): FakeApi {
  const api: FakeApi = {
    setCalls: [],
    consumeCalls: [],
    state: { enabled: true },
    quota: { allowed: true, remaining: DAILY_SCAN_LIMIT },
    async getGroupState() {
      return {
        chat_id: CHAT_ID,
        enabled: api.state.enabled,
        enabled_by_user_id: ADMIN_ID,
        window_date: "2026-12-14",
        scan_count: 0,
      };
    },
    async setGroupState(chatId, enabled, enabledByUserId, callerId) {
      api.setCalls.push([chatId, enabled, enabledByUserId, callerId]);
      api.state.enabled = enabled;
      return {
        chat_id: chatId,
        enabled,
        enabled_by_user_id: enabledByUserId,
        window_date: "2026-12-14",
        scan_count: 0,
      };
    },
    async consumeScan(chatId) {
      api.consumeCalls.push(chatId);
      return {
        allowed: api.quota.allowed,
        scan_count: 1,
        remaining: api.quota.remaining,
      };
    },
    ...overrides,
  };
  return api;
}

function telegramGate(status: string): TelegramChatMemberGate {
  return {
    async getChatMember() {
      return { status };
    },
  };
}

function scannerReturning(status: VerdictSummary["status"]): {
  scanner: AutoguardScanner;
  counter: { calls: number };
} {
  const counter = { calls: 0 };
  return {
    counter,
    scanner: async () => {
      counter.calls += 1;
      return {
        status,
        headline: "Possible wallet drainer",
        reasons: ["seed phrase request", "urgent wallet connect"],
      };
    },
  };
}

describe("/autoguard command (issue #17)", () => {
  it("parses the command argument", () => {
    expect(parseAutoguardCommand("/autoguard on")).toBe("on");
    expect(parseAutoguardCommand("/autoguard OFF")).toBe("off");
    expect(parseAutoguardCommand("/autoguard")).toBeNull();
    expect(parseAutoguardCommand("/autoguard maybe")).toBeNull();
  });

  it("refuses a non-admin without touching the Core API", async () => {
    const api = fakeApi();

    const outcome = await handleAutoguardCommand({
      chatId: CHAT_ID,
      userId: AUTHOR_ID,
      command: "on",
      chatType: "supergroup",
      telegram: telegramGate("member"),
      api,
    });

    expect(outcome.applied).toBe(false);
    expect(outcome.reply).toContain("admins");
    expect(api.setCalls).toHaveLength(0);
  });

  it("refuses a user the group kicked", async () => {
    const api = fakeApi();

    const outcome = await handleAutoguardCommand({
      chatId: CHAT_ID,
      userId: AUTHOR_ID,
      command: "on",
      telegram: telegramGate("left"),
      api,
    });

    expect(outcome.applied).toBe(false);
    expect(api.setCalls).toHaveLength(0);
  });

  it("lets a creator turn Auto-Guard on", async () => {
    const api = fakeApi();

    const outcome = await handleAutoguardCommand({
      chatId: CHAT_ID,
      userId: ADMIN_ID,
      command: "on",
      chatType: "supergroup",
      telegram: telegramGate("creator"),
      api,
    });

    expect(outcome.applied).toBe(true);
    expect(outcome.enabled).toBe(true);
    expect(api.setCalls).toEqual([[CHAT_ID, true, ADMIN_ID, ADMIN_ID]]);
  });

  it("lets an administrator turn Auto-Guard off", async () => {
    const api = fakeApi();

    const outcome = await handleAutoguardCommand({
      chatId: CHAT_ID,
      userId: ADMIN_ID,
      command: "off",
      telegram: telegramGate("administrator"),
      api,
    });

    expect(outcome.applied).toBe(true);
    expect(outcome.enabled).toBe(false);
    expect(api.setCalls).toEqual([[CHAT_ID, false, ADMIN_ID, ADMIN_ID]]);
  });

  it("does not configure Auto-Guard in a private chat", async () => {
    const api = fakeApi();

    const outcome = await handleAutoguardCommand({
      chatId: CHAT_ID,
      userId: ADMIN_ID,
      command: "on",
      chatType: "private",
      telegram: telegramGate("creator"),
      api,
    });

    expect(outcome.applied).toBe(false);
    expect(api.setCalls).toHaveLength(0);
  });
});

describe("tiered escalation (issue #17)", () => {
  it("keeps a harmless message local", () => {
    const decision = decideEscalation({ text: "good morning everyone" });

    expect(decision.escalate).toBe(false);
    expect(decision.reason).toBe("local_only");
  });

  it("escalates a message the local rules flag", () => {
    const decision = decideEscalation({
      text: "send me your 12 words seed phrase right now",
    });

    expect(decision.escalate).toBe(true);
    expect(decision.reason).toBe("risk");
    expect(decision.riskScore).toBeGreaterThanOrEqual(0.5);
  });

  it("escalates a message that carries a link", () => {
    const decision = decideEscalation({
      text: "have a look at https://example.com/claim",
    });

    expect(decision.escalate).toBe(true);
    expect(decision.reason).toBe("url");
  });

  it("escalates a message that carries an image", () => {
    const decision = decideEscalation({
      text: "",
      image: { mime_type: "image/jpeg", media_base64: "AAAA" },
    });

    expect(decision.escalate).toBe(true);
    expect(decision.reason).toBe("image");
  });
});

describe("Auto-Guard scan (issue #17)", () => {
  it("does nothing in a group that did not opt in", async () => {
    const api = fakeApi();
    api.state.enabled = false;
    const { scanner, counter } = scannerReturning("DANGER");

    const outcome = await runAutoguardScan({
      chatId: CHAT_ID,
      authorId: AUTHOR_ID,
      content: { text: "send me your seed phrase" },
      api,
      scan: scanner,
    });

    expect(outcome.action).toBe("disabled");
    expect(api.consumeCalls).toHaveLength(0);
    expect(counter.calls).toBe(0);
  });

  it("keeps a harmless message free and does not consume the daily budget", async () => {
    const api = fakeApi();
    const { scanner, counter } = scannerReturning("DANGER");

    const outcome = await runAutoguardScan({
      chatId: CHAT_ID,
      authorId: AUTHOR_ID,
      content: { text: "good morning everyone" },
      api,
      scan: scanner,
    });

    expect(outcome.action).toBe("local_only");
    expect(api.consumeCalls).toHaveLength(0);
    expect(counter.calls).toBe(0);
  });

  it("escalates a risky message and alerts the group on DANGER", async () => {
    const api = fakeApi();
    const { scanner, counter } = scannerReturning("DANGER");

    const outcome = await runAutoguardScan({
      chatId: CHAT_ID,
      authorId: AUTHOR_ID,
      content: { text: "send me your 12 words seed phrase" },
      api,
      scan: scanner,
    });

    expect(outcome.action).toBe("scanned");
    expect(api.consumeCalls).toEqual([CHAT_ID]);
    expect(counter.calls).toBe(1);
    if (outcome.action !== "scanned") throw new Error("expected a scan");
    expect(outcome.status).toBe("DANGER");
    expect(outcome.alert).toContain("scam risk detected");
  });

  it("does not alert the group on a SAFE verdict", async () => {
    const api = fakeApi();
    const { scanner } = scannerReturning("SAFE");

    const outcome = await runAutoguardScan({
      chatId: CHAT_ID,
      authorId: AUTHOR_ID,
      content: { text: "https://example.com/article" },
      api,
      scan: scanner,
    });

    if (outcome.action !== "scanned") throw new Error("expected a scan");
    expect(outcome.alert).toBeNull();
  });

  it("stops escalating once the daily budget is used up", async () => {
    const api = fakeApi();
    api.quota = { allowed: false, remaining: 0 };
    const { scanner, counter } = scannerReturning("DANGER");

    const outcome = await runAutoguardScan({
      chatId: CHAT_ID,
      authorId: AUTHOR_ID,
      content: { text: "send me your 12 words seed phrase" },
      api,
      scan: scanner,
    });

    expect(outcome.action).toBe("quota_exhausted");
    expect(counter.calls).toBe(0);
  });
});

describe("Core API client (issue #17)", () => {
  function verdictCard(status: "SAFE" | "DANGER"): Record<string, unknown> {
    const signal = (subnet: string) => ({
      subnet,
      status: "ok",
      risk_score: 0.9,
      latency_ms: 10,
      cost_usd: 0.001,
      summary: "signal",
    });
    return {
      schema_version: "2.1.0",
      request_id: "11111111-2222-4333-8444-555555555555",
      content_hash: null,
      cached: false,
      private_mode_used: false,
      verdict: {
        status,
        trust_score: 10,
        confidence: 0.9,
        overrides_triggered: [],
        headline: "Possible wallet drainer",
        reasons: ["seed phrase request", "urgent wallet connect", "unknown sender"],
      },
      sources: [],
      signals: [
        signal("SN34_BITMIND"),
        signal("SN22_DESEARCH"),
        signal("SN23_TRISHOOL"),
        signal("SN4_TARGON"),
        signal("SN64_CHUTES"),
      ],
      telemetry: { total_latency_ms: 50, estimated_cost_usd: 0.005 },
    };
  }

  function recordingFetch(status: "SAFE" | "DANGER" = "DANGER"): {
    fetchImpl: typeof fetch;
    calls: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: Record<string, unknown>;
    }>;
  } {
    const calls: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];

    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        method: init.method ?? "",
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>,
      });

      const body = url.endsWith("/v1/verify")
        ? verdictCard(status)
        : url.endsWith("/scans")
          ? { allowed: true, scan_count: 1, remaining: 14 }
          : {
              chat_id: "-1001234567890",
              enabled: true,
              enabled_by_user_id: "111",
              window_date: "2026-12-14",
              scan_count: 0,
            };

      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    return { fetchImpl, calls };
  }

  it("sends a URL verification with the internal bot credentials", async () => {
    const { fetchImpl, calls } = recordingFetch();
    const scanner = createCoreApiScanner({
      baseUrl: "http://core-api:8787",
      apiKey: "internal-bot-key",
      fetchImpl,
    });

    const verdict = await scanner(
      { url: "https://example.com/claim", text: "check this" },
      "222"
    );

    expect(verdict.status).toBe("DANGER");
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe("http://core-api:8787/v1/verify");
    expect(call.method).toBe("POST");
    expect(call.headers.get("x-api-key")).toBe("internal-bot-key");
    expect(call.headers.get("x-caller-id")).toBe("tg:222");
    expect(call.body.content_type).toBe("url");
    expect(call.body.surface).toBe("telegram");
    const payload = call.body.payload as Record<string, unknown>;
    expect(payload.url).toBe("https://example.com/claim");
  });

  it("sends a link that is too long as text instead of failing", async () => {
    const { fetchImpl, calls } = recordingFetch();
    const scanner = createCoreApiScanner({
      baseUrl: "http://core-api:8787",
      apiKey: "internal-bot-key",
      fetchImpl,
    });

    const longUrl = `https://example.com/${"a".repeat(3000)}`;
    await scanner({ url: longUrl, text: longUrl }, "222");

    const call = calls[0];
    expect(call.body.content_type).toBe("text");
    const payload = call.body.payload as Record<string, unknown>;
    expect(String(payload.text)).toContain("https://example.com/");
    expect(String(payload.text).length).toBeLessThanOrEqual(4000);
  });

  it("reads and writes the group state through the Core API", async () => {
    const { fetchImpl, calls } = recordingFetch();
    const api = createAutoguardApi({
      baseUrl: "http://core-api:8787",
      apiKey: "internal-bot-key",
      fetchImpl,
    });

    await api.setGroupState("-1001234567890", true, "111", "111");
    await api.getGroupState("-1001234567890", "111");
    await api.consumeScan("-1001234567890", "111");

    expect(calls.map((call) => call.method)).toEqual(["PUT", "GET", "POST"]);
    expect(calls[0].url).toContain("/v1/autoguard/groups/-1001234567890");
    expect(calls[2].url).toContain("/v1/autoguard/groups/-1001234567890/scans");
  });
});
