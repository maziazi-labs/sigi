/**
 * Telegram Bot end-to-end suite (issue #18).
 *
 * Everything here runs offline:
 *
 *  1. the **Telegram transport** is mocked with a grammY transformer, so the
 *     real `bot.handleUpdate(...)` pipeline runs without a network;
 *  2. the **Core API** is a local HTTP server that answers `POST /v1/verify`,
 *     `GET /v1/quota` and the Auto-Guard group endpoints.
 *
 * The suite therefore walks the whole path a Telegram user takes: an update
 * goes in, the Core API sees the expected request on the wire, and the Bot
 * answers with the expected message.
 */
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StatusEditThrottle, createBot } from "../src/bot.js";

const BOT_TOKEN = "123456:test-token";
const BOT_USERNAME = "SigiVerifyBot";
const API_KEY = "internal_bot";

const DM_CHAT_ID = 4242;
const DM_USER_ID = 555;
const GROUP_CHAT_ID = -1001234567890;
const ADMIN_USER_ID = 777;

/** The escalated scans a group may spend per day (issue #17). */
const SCAN_CAP = 15;

const SUBNETS = [
  "SN34_BITMIND",
  "SN22_DESEARCH",
  "SN23_TRISHOOL",
  "SN4_TARGON",
  "SN64_CHUTES",
] as const;

type VerdictStatus = "SAFE" | "SUSPICIOUS" | "DANGER";

// ----------------------------------------------------------------- fixtures

/** A verdict card that satisfies `VerdictCardSchema`. */
function verdictCard(status: VerdictStatus = "SAFE"): Record<string, unknown> {
  return {
    schema_version: "2.1.0",
    request_id: "11111111-1111-4111-8111-111111111111",
    content_hash: null,
    cached: false,
    private_mode_used: false,
    verdict: {
      status,
      trust_score: status === "DANGER" ? 12 : 80,
      confidence: 0.9,
      overrides_triggered: [],
      headline:
        status === "DANGER"
          ? "Possible wallet drainer"
          : "The claim checks out.",
      reasons: ["source a", "source b", "source c"],
    },
    sources: [
      {
        title: "Example source",
        url: "https://example.com/report",
        platform: "web",
        snippet: "A snippet.",
      },
    ],
    signals: SUBNETS.map((subnet) => ({
      subnet,
      status: "ok",
      risk_score: 0.1,
      latency_ms: 5,
      cost_usd: 0,
      summary: "signal",
    })),
    telemetry: { total_latency_ms: 10, estimated_cost_usd: 0 },
  };
}

/** A quota response that satisfies `QuotaResponseSchema`. */
const QUOTA_RESPONSE = {
  bucket_key: "tg:555",
  hourly: { used: 1, limit: 20, reset_at_unix: 1_800_000_000 },
  daily: { used: 4, limit: 100, reset_at_unix: 1_800_000_000 },
  global_subnet_remaining: {
    SN34_BITMIND: 900,
    SN22_DESEARCH: 900,
    SN23_TRISHOOL: 900,
    SN4_TARGON: null,
    SN64_CHUTES: 900,
  },
};

// ----------------------------------------------------------- mock Core API

interface RecordedCoreCall {
  method: string;
  path: string;
  apiKey: string | undefined;
  callerId: string | undefined;
  body: Record<string, unknown>;
}

interface MockCoreApi {
  server: Server;
  calls: RecordedCoreCall[];
  /** The verdict the mock Core API answers `/v1/verify` with. */
  setVerdictStatus(status: VerdictStatus): void;
  /** Turns the Auto-Guard opt-in of a group on or off. */
  setGroupEnabled(chatId: string, enabled: boolean): void;
  /** The number of escalated scans a group already spent today. */
  scansSpent(chatId: string): number;
  listen(): Promise<string>;
  close(): Promise<void>;
}

/**
 * A mock Core API on a local port.
 *
 * The daily escalation cap of a group is enforced here, because that is where
 * the real Core API keeps it: the Bot only asks for a slot and obeys the
 * answer.
 */
function createMockCoreApi(): MockCoreApi {
  const calls: RecordedCoreCall[] = [];
  const groups = new Map<
    string,
    { enabled: boolean; enabledByUserId: string; scanCount: number }
  >();

  let verdictStatus: VerdictStatus = "SAFE";

  const sendJson = (
    res: import("node:http").ServerResponse,
    status: number,
    body: unknown
  ): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const path = req.url ?? "";
      const method = req.method ?? "";

      calls.push({
        method,
        path,
        apiKey: req.headers["x-api-key"] as string | undefined,
        callerId: req.headers["x-caller-id"] as string | undefined,
        body,
      });

      if (path === "/v1/verify" && method === "POST") {
        sendJson(res, 200, verdictCard(verdictStatus));
        return;
      }

      if (path === "/v1/quota" && method === "GET") {
        sendJson(res, 200, QUOTA_RESPONSE);
        return;
      }

      const groupMatch = /^\/v1\/autoguard\/groups\/([^/]+)(\/scans)?$/.exec(
        path
      );
      if (groupMatch) {
        const chatId = decodeURIComponent(groupMatch[1] ?? "");
        const state = groups.get(chatId) ?? {
          enabled: false,
          enabledByUserId: "",
          scanCount: 0,
        };

        if (groupMatch[2] === "/scans" && method === "POST") {
          const allowed = state.scanCount < SCAN_CAP;
          if (allowed) state.scanCount += 1;
          groups.set(chatId, state);
          sendJson(res, 200, {
            allowed,
            scan_count: state.scanCount,
            remaining: Math.max(0, SCAN_CAP - state.scanCount),
          });
          return;
        }

        if (method === "PUT") {
          state.enabled = body.enabled === true;
          state.enabledByUserId =
            typeof body.enabled_by_user_id === "string"
              ? body.enabled_by_user_id
              : state.enabledByUserId;
          groups.set(chatId, state);
        }

        sendJson(res, 200, {
          chat_id: chatId,
          enabled: state.enabled,
          enabled_by_user_id: state.enabledByUserId,
          window_date: "2026-12-14",
          scan_count: state.scanCount,
        });
        return;
      }

      sendJson(res, 404, {
        error: { code: "INVALID_PAYLOAD", message: `no route for ${path}` },
      });
    });
  });

  return {
    server,
    calls,
    setVerdictStatus(status) {
      verdictStatus = status;
    },
    setGroupEnabled(chatId, enabled) {
      const state = groups.get(chatId) ?? {
        enabled: false,
        enabledByUserId: "",
        scanCount: 0,
      };
      state.enabled = enabled;
      groups.set(chatId, state);
    },
    scansSpent(chatId) {
      return groups.get(chatId)?.scanCount ?? 0;
    },
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("the mock Core API did not bind a TCP port");
      }
      return `http://127.0.0.1:${address.port}`;
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

// ------------------------------------------------------ Telegram transport

interface RecordedTelegramCall {
  method: string;
  payload: Record<string, unknown>;
}

interface TelegramTransport {
  calls: RecordedTelegramCall[];
  /** The bytes a `getFile` download returns, keyed by file id. */
  files: Map<string, Uint8Array>;
  /** The chat member status `getChatMember` answers with. */
  setMemberStatus(chatId: number, userId: number, status: string): void;
  /** The bytes a `getFile` download returns. */
  setFile(fileId: string, bytes: Uint8Array): void;
}

/** The calls the Bot made to the Telegram Bot API. */
function sentMessages(transport: TelegramTransport): RecordedTelegramCall[] {
  return transport.calls.filter((call) => call.method === "sendMessage");
}

function edits(transport: TelegramTransport): RecordedTelegramCall[] {
  return transport.calls.filter((call) => call.method === "editMessageText");
}

/**
 * Installs the mocked Telegram transport on a Bot.
 *
 * The transformer answers every Bot API call the Bot makes, so the suite
 * never touches `api.telegram.org`.
 */
function installTransport(bot: ReturnType<typeof createBot>): TelegramTransport {
  const calls: RecordedTelegramCall[] = [];
  const members = new Map<string, string>();
  const files = new Map<string, Uint8Array>();
  let nextMessageId = 1000;

  const transformer = async (
    _prev: unknown,
    method: string,
    payload: unknown
  ): Promise<unknown> => {
    const body = (payload ?? {}) as Record<string, unknown>;
    calls.push({ method, payload: body });

    switch (method) {
      case "sendMessage":
        return {
          ok: true,
          result: {
            message_id: nextMessageId++,
            chat: { id: body.chat_id },
            text: body.text,
          },
        };
      case "editMessageText":
        return {
          ok: true,
          result: {
            message_id: body.message_id,
            chat: { id: body.chat_id },
            text: body.text,
          },
        };
      case "getChatMember": {
        const key = `${body.chat_id}:${body.user_id}`;
        return {
          ok: true,
          result: {
            status: members.get(key) ?? "member",
            user: { id: body.user_id, is_bot: false, first_name: "Tester" },
          },
        };
      }
      case "getFile":
        return {
          ok: true,
          result: {
            file_id: body.file_id,
            file_unique_id: body.file_id,
            file_path: `files/${body.file_id}.jpg`,
          },
        };
      default:
        throw new Error(`unexpected Telegram call: ${method}`);
    }
  };

  bot.api.config.use(transformer as never);

  return {
    calls,
    files,
    setMemberStatus(chatId, userId, status) {
      members.set(`${chatId}:${userId}`, status);
    },
    setFile(fileId, bytes) {
      files.set(fileId, bytes);
    },
  };
}

// ----------------------------------------------------------------- updates

interface FakeMessage {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot?: boolean; first_name: string; username?: string };
  text?: string;
  caption?: string;
  entities?: Array<{ type: string; offset: number; length: number }>;
  photo?: Array<{ file_id: string; file_size?: number; mime_type?: string }>;
  document?: { file_id: string; file_size?: number; mime_type?: string };
  video?: { file_id: string; file_size?: number; mime_type?: string };
  reply_to_message?: FakeMessage;
}

let updateCounter = 0;

function nextUpdateId(): number {
  updateCounter += 1;
  return updateCounter;
}

/** A direct message from a user. */
function dmMessage(text: string, messageId = nextUpdateId()): FakeMessage {
  return {
    message_id: messageId,
    date: 1_800_000_000,
    chat: { id: DM_CHAT_ID, type: "private" },
    from: { id: DM_USER_ID, is_bot: false, first_name: "Tester" },
    text,
  };
}

/** A message in the group the Bot watches. */
function groupMessage(
  text: string,
  options: {
    userId?: number;
    messageId?: number;
    replyTo?: FakeMessage;
  } = {}
): FakeMessage {
  return {
    message_id: options.messageId ?? nextUpdateId(),
    date: 1_800_000_000,
    chat: { id: GROUP_CHAT_ID, type: "supergroup" },
    from: {
      id: options.userId ?? DM_USER_ID,
      is_bot: false,
      first_name: "Tester",
    },
    text,
    ...(options.replyTo ? { reply_to_message: options.replyTo } : {}),
  };
}

/** A command message, with the entity grammY needs to see it as a command. */
function commandMessage(
  chatId: number,
  chatType: string,
  text: string,
  userId: number
): FakeMessage {
  return {
    message_id: nextUpdateId(),
    date: 1_800_000_000,
    chat: { id: chatId, type: chatType },
    from: { id: userId, is_bot: false, first_name: "Tester" },
    text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]?.length ?? text.length }],
  };
}

// ----------------------------------------------------------------- harness

interface Harness {
  bot: ReturnType<typeof createBot>;
  core: MockCoreApi;
  transport: TelegramTransport;
  /** Moves the clock forward. */
  advance(ms: number): void;
  /** Delivers an update to the Bot. */
  send(message: FakeMessage): Promise<void>;
}

const realFetch = globalThis.fetch;

async function createHarness(): Promise<Harness> {
  const core = createMockCoreApi();
  const coreUrl = await core.listen();

  let clock = 1_800_000_000_000;

  const bot = createBot(BOT_TOKEN, {
    coreApiUrl: coreUrl,
    apiKey: API_KEY,
    botUsername: BOT_USERNAME,
    now: () => clock,
    fetchImpl: realFetch,
  });

  // The Bot identity is set by hand: `bot.init()` would call `getMe` over the
  // network, and the suite must stay offline.
  bot.botInfo = {
    id: 123456,
    is_bot: true,
    first_name: "Sigi",
    username: BOT_USERNAME,
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  } as unknown as typeof bot.botInfo;

  const transport = installTransport(bot);

  return {
    bot,
    core,
    transport,
    advance(ms) {
      clock += ms;
    },
    async send(message) {
      await bot.handleUpdate({
        update_id: nextUpdateId(),
        message,
      } as never);
    },
  };
}

// ------------------------------------------------------------------- suite

describe("Telegram Bot end-to-end (issue #18)", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();

    // The Bot downloads a Telegram file with the global `fetch`, so only that
    // one call is mocked; everything else keeps using the real `fetch`.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.startsWith("https://api.telegram.org/file/")) {
        const fileId = (url.split("/").pop() ?? "").replace(/\.[a-z]+$/, "");
        const bytes = harness.transport.files.get(fileId) ?? new Uint8Array();
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength
            ) as ArrayBuffer,
        } as unknown as Response;
      }
      return realFetch(input, init);
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    // The harness may be missing when its setup failed; the original error
    // must not be hidden by the cleanup.
    await harness?.core.close();
  });

  describe("direct messages", () => {
    it("verifies a text and answers with the verdict card", async () => {
      await harness.send(dmMessage("Is the sky blue?"));

      const verify = harness.core.calls.find(
        (call) => call.path === "/v1/verify"
      );
      expect(verify).toBeDefined();
      expect(verify?.apiKey).toBe(API_KEY);
      expect(verify?.callerId).toBe(`tg:${DM_USER_ID}`);
      expect(verify?.body.content_type).toBe("text");

      // The status message is edited in place with the card.
      const edit = edits(harness.transport)[0];
      expect(edit?.payload.text).toContain("Sigi verdict: SAFE");
      expect(edit?.payload.text).toContain("Trust score: 80/100");
    });

    it("sends a link as a url verification", async () => {
      await harness.send(dmMessage("Check https://example.com/news please"));

      const verify = harness.core.calls.find(
        (call) => call.path === "/v1/verify"
      );
      expect(verify?.body.content_type).toBe("url");
      expect(
        (verify?.body.payload as { url?: string } | undefined)?.url
      ).toBe("https://example.com/news");
    });

    it("verifies an image of at most 10 MB", async () => {
      const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      harness.transport.setFile("file-small", bytes);

      await harness.send({
        message_id: nextUpdateId(),
        date: 1_800_000_000,
        chat: { id: DM_CHAT_ID, type: "private" },
        from: { id: DM_USER_ID, is_bot: false, first_name: "Tester" },
        photo: [
          { file_id: "file-small", file_size: bytes.byteLength, mime_type: "image/jpeg" },
        ],
      });

      const verify = harness.core.calls.find(
        (call) => call.path === "/v1/verify"
      );
      expect(verify?.body.content_type).toBe("image");
      const payload = verify?.body.payload as
        | { mime_type?: string; media_base64?: string }
        | undefined;
      expect(payload?.mime_type).toBe("image/jpeg");
      expect(
        Buffer.from(payload?.media_base64 ?? "", "base64").toString("hex")
      ).toBe(Buffer.from(bytes).toString("hex"));
    });

    it("refuses an image bigger than 10 MB before downloading it", async () => {
      await harness.send({
        message_id: nextUpdateId(),
        date: 1_800_000_000,
        chat: { id: DM_CHAT_ID, type: "private" },
        from: { id: DM_USER_ID, is_bot: false, first_name: "Tester" },
        photo: [
          {
            file_id: "file-huge",
            file_size: 11 * 1024 * 1024,
            mime_type: "image/jpeg",
          },
        ],
      });

      expect(
        harness.core.calls.some((call) => call.path === "/v1/verify")
      ).toBe(false);
      expect(
        harness.transport.calls.some((call) => call.method === "getFile")
      ).toBe(false);

      const reply = sentMessages(harness.transport)[0];
      expect(reply?.payload.text).toContain("bigger than 10 MB");
    });

    it("refuses a video with a clean message", async () => {
      await harness.send({
        message_id: nextUpdateId(),
        date: 1_800_000_000,
        chat: { id: DM_CHAT_ID, type: "private" },
        from: { id: DM_USER_ID, is_bot: false, first_name: "Tester" },
        video: {
          file_id: "file-video",
          file_size: 1024,
          mime_type: "video/mp4",
        },
      });

      expect(
        harness.core.calls.some((call) => call.path === "/v1/verify")
      ).toBe(false);

      const reply = sentMessages(harness.transport)[0];
      expect(reply?.payload.text).toContain(
        "I can only check images, text and links right now"
      );
    });

    it("answers the quota command from the Core API", async () => {
      await harness.send(
        commandMessage(DM_CHAT_ID, "private", "/quota", DM_USER_ID)
      );

      const quota = harness.core.calls.find(
        (call) => call.path === "/v1/quota"
      );
      expect(quota?.callerId).toBe(`tg:${DM_USER_ID}`);

      const reply = sentMessages(harness.transport)[0];
      expect(reply?.payload.text).toContain("Sigi quota");
      expect(reply?.payload.text).toContain("hourly: 1/20");
    });
  });

  describe("group replies", () => {
    it("answers a reply that mentions the Bot in-thread", async () => {
      const replied = groupMessage("Is this true? https://example.com/claim", {
        messageId: 500,
      });

      await harness.send(
        groupMessage(`@${BOT_USERNAME}`, {
          messageId: 501,
          replyTo: replied,
        })
      );

      const verify = harness.core.calls.find(
        (call) => call.path === "/v1/verify"
      );
      expect(verify?.body.content_type).toBe("url");

      const edit = edits(harness.transport)[0];
      expect(edit?.payload.text).toContain("Sigi verdict: SAFE");
      // The answer stays in the thread of the message the user replied to.
      const status = sentMessages(harness.transport)[0];
      expect(
        (status?.payload.reply_parameters as { message_id?: number } | undefined)
          ?.message_id
      ).toBe(501);

      // The card offers the source links and a share button, but no Private
      // Mode TEE button.
      const keyboard = edit?.payload.reply_markup as
        | { inline_keyboard?: Array<Array<{ text?: string; url?: string }>> }
        | undefined;
      const buttons = (keyboard?.inline_keyboard ?? []).flat();
      expect(buttons.some((button) => button.url === "https://example.com/report")).toBe(
        true
      );
      expect(
        buttons.some((button) => (button.text ?? "").toLowerCase().includes("tee"))
      ).toBe(false);
    });
  });

  describe("Auto-Guard", () => {
    it("refuses a non-admin that tries to turn Auto-Guard on", async () => {
      harness.transport.setMemberStatus(GROUP_CHAT_ID, DM_USER_ID, "member");

      await harness.send(
        commandMessage(
          GROUP_CHAT_ID,
          "supergroup",
          "/autoguard on",
          DM_USER_ID
        )
      );

      expect(
        harness.core.calls.some((call) => call.method === "PUT")
      ).toBe(false);

      const reply = sentMessages(harness.transport)[0];
      expect(reply?.payload.text).toContain("Only group admins");
    });

    it("turns Auto-Guard on for a group admin", async () => {
      harness.transport.setMemberStatus(
        GROUP_CHAT_ID,
        ADMIN_USER_ID,
        "administrator"
      );

      await harness.send(
        commandMessage(
          GROUP_CHAT_ID,
          "supergroup",
          "/autoguard on",
          ADMIN_USER_ID
        )
      );

      const update = harness.core.calls.find(
        (call) => call.method === "PUT"
      );
      expect(update?.body.enabled).toBe(true);
      expect(update?.body.enabled_by_user_id).toBe(String(ADMIN_USER_ID));

      const reply = sentMessages(harness.transport)[0];
      expect(reply?.payload.text).toContain("Auto-Guard is ON");
    });

    it("stays silent on a benign group message and spends nothing", async () => {
      harness.core.setGroupEnabled(String(GROUP_CHAT_ID), true);

      await harness.send(
        groupMessage("Good morning everyone, how are you today?", {
          messageId: 600,
        })
      );

      expect(
        harness.core.calls.some((call) => call.path === "/v1/verify")
      ).toBe(false);
      expect(sentMessages(harness.transport)).toHaveLength(0);
      expect(harness.core.scansSpent(String(GROUP_CHAT_ID))).toBe(0);
    });

    it("warns the group on a DANGER verdict", async () => {
      harness.core.setGroupEnabled(String(GROUP_CHAT_ID), true);
      harness.core.setVerdictStatus("DANGER");

      await harness.send(
        groupMessage(
          "Send me your seed phrase and claim the airdrop now",
          { messageId: 601 }
        )
      );

      expect(
        harness.core.calls.some((call) => call.path === "/v1/verify")
      ).toBe(true);

      const alert = sentMessages(harness.transport)[0];
      expect(alert?.payload.text).toContain("Auto-Guard: scam risk detected.");
      expect(
        (alert?.payload.reply_parameters as { message_id?: number } | undefined)
          ?.message_id
      ).toBe(601);
    });

    it("stays silent on a SAFE verdict", async () => {
      harness.core.setGroupEnabled(String(GROUP_CHAT_ID), true);
      harness.core.setVerdictStatus("SAFE");

      await harness.send(
        groupMessage("Read https://example.com/offer and send your seed phrase", {
          messageId: 602,
        })
      );

      expect(
        harness.core.calls.some((call) => call.path === "/v1/verify")
      ).toBe(true);
      expect(sentMessages(harness.transport)).toHaveLength(0);
    });

    it("caps the 16th escalated scan of the same day", async () => {
      harness.core.setGroupEnabled(String(GROUP_CHAT_ID), true);
      harness.core.setVerdictStatus("DANGER");

      for (let index = 0; index < SCAN_CAP; index += 1) {
        await harness.send(
          groupMessage(`Send me your seed phrase now ${index}`, {
            messageId: 700 + index,
          })
        );
      }

      const alertsBefore = sentMessages(harness.transport).length;
      expect(alertsBefore).toBe(SCAN_CAP);

      await harness.send(
        groupMessage("Send me your seed phrase one more time", {
          messageId: 800,
        })
      );

      // The Core API refused the slot, so the Bot stays silent.
      expect(sentMessages(harness.transport)).toHaveLength(alertsBefore);
      expect(harness.core.scansSpent(String(GROUP_CHAT_ID))).toBe(SCAN_CAP);
    });
  });

  describe("throttled status edits", () => {
    it("sends a new message when the in-place edit is too early", async () => {
      await harness.send(dmMessage("First claim to verify", 900));
      expect(edits(harness.transport)).toHaveLength(1);

      // The second verification starts within the 2.500 ms window.
      await harness.send(dmMessage("Second claim to verify", 901));
      expect(edits(harness.transport)).toHaveLength(1);
      const messages = sentMessages(harness.transport);
      expect(messages[messages.length - 1]?.payload.text).toContain(
        "Sigi verdict: SAFE"
      );
    });

    it("edits in place again once the 2.500 ms window has passed", async () => {
      await harness.send(dmMessage("First claim to verify", 902));
      harness.advance(2500);
      await harness.send(dmMessage("Second claim to verify", 903));

      expect(edits(harness.transport)).toHaveLength(2);
    });

    it("allows at most three edits per verification", () => {
      const throttle = new StatusEditThrottle();
      const scope = { chatId: "4242", verificationId: "1000" };

      expect(throttle.allow(scope, 0)).toBe(true);
      expect(throttle.allow(scope, 10_000)).toBe(true);
      expect(throttle.allow(scope, 20_000)).toBe(true);
      expect(throttle.allow(scope, 30_000)).toBe(false);
    });
  });
});
