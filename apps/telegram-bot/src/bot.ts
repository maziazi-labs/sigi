import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard } from "grammy";
import {
  QuotaResponseSchema,
  VerdictCardSchema,
  type AutoguardGroupState,
  type QuotaResponse,
  type VerdictCard,
  type VerdictStatus,
} from "@sigi/shared-types";

import {
  AUTOGUARD_MESSAGES,
  createAutoguardApi,
  createCoreApiScanner,
  handleAutoguardCommand,
  parseAutoguardCommand,
  runAutoguardScan,
  type AutoguardApi,
  type AutoguardScanner,
} from "./autoguard.js";
import {
  buildImagePayload,
  inspectMedia,
  type ImageMimeType,
  type MediaFileMeta,
} from "./media.js";

/**
 * @SigiVerifyBot — the Telegram surface (issue #7).
 *
 * The Bot never decides anything on its own: it forwards the content to
 * the Core API with the `internal_bot` credentials (`X-API-Key` plus
 * `X-Caller-Id: tg:<user_id>`) and renders the verdict card that comes
 * back. Auto-Guard reuses the tiered escalation of issue #17, so a group
 * that opted in only spends a subnet call when the message deserves it.
 */

const token = process.env.TELEGRAM_BOT_TOKEN;
const coreApiUrl = process.env.CORE_API_URL ?? "http://localhost:8787";
const internalBotApiKey = process.env.INTERNAL_BOT_API_KEY ?? "";
// The fallback is the handle we own. Telegram reports the live handle on
// startup, so a stale `TELEGRAM_BOT_USERNAME` only affects the fallback.
const botUsername = (
  process.env.TELEGRAM_BOT_USERNAME ?? "SigiVerifyBot"
).toLowerCase();

/** Telegram's own limit for an in-place edit (SPEC 4). */
export const MIN_EDIT_INTERVAL_MS = 2500;

/** Maximum in-place edits per verification (SPEC 4). */
export const MAX_EDITS_PER_VERIFICATION = 3;

/** Shortest text the Core API accepts for a text verification. */
const MIN_TEXT_LENGTH = 3;

/** Longest text the Core API accepts. */
const MAX_TEXT_LENGTH = 4000;

/** Longest URL the Core API accepts. */
const MAX_URL_LENGTH = 2048;

/**
 * How long the Bot waits for the Core API. A request that hangs would leave
 * the user waiting for a verdict that never comes, so it is given up on.
 */
export const CORE_API_TIMEOUT_MS = 30_000;

/**
 * Longest inline query of the "Share verdict" button. The headline comes
 * from the Core API and is not bounded by the contract, so the query is
 * cut to keep the button valid.
 */
const MAX_SHARE_QUERY_LENGTH = 64;

const URL_PATTERN = /\bhttps?:\/\/\S+/i;

/**
 * The commands the Bot answers itself. A message that starts with one of
 * them is a command, not a claim, so it is never verified.
 */
const BOT_COMMANDS = ["/start", "/verify", "/quota", "/autoguard"];

/**
 * Characters a switch-inline query may carry. The headline comes from the
 * Core API and is not bounded by the contract, so it is reduced to this
 * alphabet before it becomes an inline query.
 */
const SWITCH_INLINE_ALLOWED = /[^A-Za-z0-9_-]+/g;

const STATUS_ICONS: Record<VerdictStatus, string> = {
  SAFE: "🟢",
  SUSPICIOUS: "🟠",
  DANGER: "🔴",
  UNVERIFIED: "⚪",
};

// ----------------------------------------------------------------- Core API

export interface CoreApiClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

/** Content of a message that can be sent to the Core API. */
export interface VerifyContent {
  text?: string;
  url?: string;
  image?: { mime_type: ImageMimeType; media_base64: string };
}

async function coreApiRequest(
  options: CoreApiClientOptions,
  path: string,
  init: { method: string; callerId: string; body?: unknown }
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = new Headers();
  headers.set("x-api-key", options.apiKey);
  headers.set("x-caller-id", `tg:${init.callerId}`);
  if (init.body !== undefined) {
    headers.set("content-type", "application/json");
  }

  const base = options.baseUrl.replace(/\/+$/, "");
  const response = await fetchImpl(`${base}${path}`, {
    method: init.method,
    headers,
    signal: AbortSignal.timeout(CORE_API_TIMEOUT_MS),
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

  if (!response.ok) {
    throw new Error(
      `Core API request to ${path} failed with status ${response.status}`
    );
  }
  return response.json();
}

/**
 * Builds the Core API verification request. A link that is longer than the
 * Core API accepts travels as plain text, so the request never fails on a
 * payload the API would reject.
 */
export function buildVerifyRequest(
  content: VerifyContent
): Record<string, unknown> {
  const base = {
    request_id: randomUUID(),
    surface: "telegram",
    // The copy of the Bot is English, so the verdict is asked for in
    // English too.
    options: { private_mode_tee: false, language: "en" },
  };
  const text = content.text?.slice(0, MAX_TEXT_LENGTH);

  if (content.image) {
    return {
      ...base,
      content_type: "image",
      payload: {
        mime_type: content.image.mime_type,
        media_base64: content.image.media_base64,
        ...(text ? { text } : {}),
      },
    };
  }
  if (content.url && content.url.length <= MAX_URL_LENGTH) {
    return {
      ...base,
      content_type: "url",
      payload: { url: content.url, ...(text ? { text } : {}) },
    };
  }
  return {
    ...base,
    content_type: "text",
    payload: { text: (text ?? content.url ?? "").slice(0, MAX_TEXT_LENGTH) },
  };
}

/** Verifies a piece of content through the Core API. */
export async function verifyWithCoreApi(
  options: CoreApiClientOptions,
  callerId: string,
  content: VerifyContent
): Promise<VerdictCard> {
  const body = await coreApiRequest(options, "/v1/verify", {
    method: "POST",
    callerId,
    body: buildVerifyRequest(content),
  });
  return VerdictCardSchema.parse(body);
}

/** Reads the caller quota from the Core API. */
export async function fetchQuotaWithCoreApi(
  options: CoreApiClientOptions,
  callerId: string
): Promise<QuotaResponse> {
  const body = await coreApiRequest(options, "/v1/quota", {
    method: "GET",
    callerId,
  });
  return QuotaResponseSchema.parse(body);
}

// ---------------------------------------------------------------- rendering

/** Renders the verdict card: status icon, trust score, reasons, subnets. */
export function renderVerdictCard(card: VerdictCard): {
  text: string;
  keyboard: InlineKeyboard;
} {
  const icon = STATUS_ICONS[card.verdict.status];
  const trust =
    card.verdict.trust_score === null
      ? "n/a"
      : `${card.verdict.trust_score}/100`;
  const confidence = `${Math.round(card.verdict.confidence * 100)}%`;

  const lines = [
    `${icon} Sigi verdict: ${card.verdict.status}`,
    `Trust score: ${trust} · confidence ${confidence}`,
    "",
    card.verdict.headline,
    "",
    ...card.verdict.reasons.map((reason, index) => `${index + 1}. ${reason}`),
    "",
    "Subnets:",
    ...card.signals.map(
      (signal) =>
        `• ${signal.subnet} — ${signal.status}${
          signal.risk_score === null
            ? ""
            : `, risk ${signal.risk_score.toFixed(2)}`
        } (${signal.latency_ms} ms) — ${signal.summary}`
    ),
  ];

  const keyboard = new InlineKeyboard();
  for (const source of card.sources.slice(0, 5)) {
    keyboard.url(source.title.slice(0, 64) || source.url, source.url).row();
  }
  keyboard.switchInline(
    "Share verdict",
    buildShareQuery(card.verdict.status, card.verdict.headline)
  );

  return { text: lines.join("\n"), keyboard };
}

/**
 * Builds the inline query of the "Share verdict" button.
 *
 * The headline comes from the Core API and is not bounded by the contract,
 * so the query is reduced to the characters a switch-inline query may
 * carry and then cut to 64 characters.
 */
export function buildShareQuery(status: VerdictStatus, headline: string): string {
  const cleaned = `${status}: ${headline}`.replace(SWITCH_INLINE_ALLOWED, "_");
  return cleaned.slice(0, MAX_SHARE_QUERY_LENGTH);
}

/** Renders the personal quota of the caller. */
export function renderQuota(quota: QuotaResponse): string {
  const lines = [
    "📊 Sigi quota",
    `• hourly: ${quota.hourly.used}/${quota.hourly.limit}`,
    `• daily: ${quota.daily.used}/${quota.daily.limit}`,
    "",
    "Global subnet budget today:",
    ...Object.entries(quota.global_subnet_remaining).map(
      ([subnet, remaining]) =>
        `• ${subnet}: ${remaining === null ? "no daily cap" : remaining}`
    ),
  ];
  return lines.join("\n");
}

// ----------------------------------------------------------------- throttle

/**
 * Throttles the in-place status message (SPEC 4): at most one edit every
 * 2.500 ms and at most three edits per verification, so the Bot cannot
 * hit the Telegram 429 rate limit.
 */
export class StatusEditThrottle {
  private readonly lastEditAt = new Map<string, number>();
  private readonly editCounts = new Map<string, number>();

  /**
   * How many verifications are remembered. The Bot runs for months, so the
   * counters of the finished verifications are dropped instead of piling
   * up for the lifetime of the process.
   */
  private static readonly MAX_TRACKED_VERIFICATIONS = 1000;

  constructor(
    private readonly minIntervalMs: number = MIN_EDIT_INTERVAL_MS,
    private readonly maxEdits: number = MAX_EDITS_PER_VERIFICATION
  ) {}

  /**
   * Records an edit and reports whether it is allowed right now.
   *
   * The 2.500 ms gap is counted per chat, because that is the scope of
   * Telegram's own rate limit; the number of edits is counted per
   * verification, because that is what the three-edit budget covers.
   */
  allow(scope: { chatId: string; verificationId: string }, now: number): boolean {
    const last = this.lastEditAt.get(scope.chatId);
    if (last !== undefined && now - last < this.minIntervalMs) {
      return false;
    }
    const count = this.editCounts.get(scope.verificationId) ?? 0;
    if (count >= this.maxEdits) {
      return false;
    }
    this.lastEditAt.set(scope.chatId, now);
    this.editCounts.set(scope.verificationId, count + 1);
    this.forgetOldVerifications();
    return true;
  }

  /** Drops the counters of the verifications that were forgotten first. */
  private forgetOldVerifications(): void {
    while (
      this.editCounts.size > StatusEditThrottle.MAX_TRACKED_VERIFICATIONS
    ) {
      const oldest = this.editCounts.keys().next();
      if (oldest.done) return;
      this.editCounts.delete(oldest.value);
    }
  }
}

// ------------------------------------------------------------------ context

/** Structural subset of a Telegram message. */
export interface SigiMessage {
  message_id: number;
  text?: string;
  caption?: string;
  photo?: readonly MediaFileMeta[];
  document?: MediaFileMeta;
  video?: MediaFileMeta;
  audio?: MediaFileMeta;
  voice?: MediaFileMeta;
  animation?: MediaFileMeta;
  from?: { id: number; username?: string; is_bot?: boolean };
  reply_to_message?: SigiMessage;
}

/** The Telegram operations the handlers need. */
export interface ReplyPort {
  send(
    text: string,
    options?: {
      reply_parameters?: { message_id: number };
      reply_markup?: InlineKeyboard;
    }
  ): Promise<{ message_id: number }>;
  editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    options?: { reply_markup?: InlineKeyboard }
  ): Promise<void>;
}

/** Everything a handler needs besides the message itself. */
export interface SigiHandlerDeps {
  core: CoreApiClientOptions;
  api: AutoguardApi;
  scanner: AutoguardScanner;
  throttle: StatusEditThrottle;
  now: () => number;
  botUsername: string;
  /** Downloads the bytes of a Telegram file. */
  downloadFile: (file: MediaFileMeta) => Promise<Uint8Array>;
  getChatMember: (
    chatId: number,
    userId: number
  ) => Promise<{ status: string }>;
}

export interface SigiContext {
  message: SigiMessage;
  chat: { id: number; type: string };
  from?: { id: number; username?: string; is_bot?: boolean };
  reply: ReplyPort;
}

// ---------------------------------------------------------------- resolving

export type VerificationTarget =
  | { ok: true; kind: "text"; text: string }
  | { ok: true; kind: "url"; url: string; text: string }
  | { ok: true; kind: "image"; file: MediaFileMeta; caption?: string }
  | { ok: false; message: string };

/** The closing bracket and the bracket that opens it. */
const BRACKET_PAIRS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
};

/**
 * Removes the punctuation that follows a link in a sentence, so the Core
 * API does not fetch a host such as `example.com,` and no path keeps a
 * trailing comma. A closing bracket is only removed when it has no
 * matching opening bracket, so `…/Foo_(bar)` stays intact.
 */
export function trimUrlPunctuation(candidate: string): string {
  let end = candidate.length;
  while (end > 0) {
    const char = candidate[end - 1];
    if (". ,;:!?'\"".includes(char)) {
      end -= 1;
      continue;
    }
    const opener = BRACKET_PAIRS[char];
    if (opener) {
      const prefix = candidate.slice(0, end - 1);
      const closers = prefix.split(char).length - 1;
      const openers = prefix.split(opener).length - 1;
      // The bracket closes an opening bracket of the link, so it belongs
      // to the link itself.
      if (openers > closers) break;
      end -= 1;
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
}

function extractUrl(text: string): string | undefined {
  const match = URL_PATTERN.exec(text);
  return match ? trimUrlPunctuation(match[0]) : undefined;
}

/**
 * Decides what to verify from a message. The decision only uses the
 * Telegram metadata, so an oversized image or a video is refused before a
 * single byte is downloaded.
 */
export function resolveTarget(message: SigiMessage): VerificationTarget {
  const decision = inspectMedia(message);
  if (!decision.ok) {
    return { ok: false, message: decision.message };
  }

  const text = message.text ?? message.caption ?? "";
  if (decision.kind === "image" && decision.file) {
    return {
      ok: true,
      kind: "image",
      file: decision.file,
      ...(message.caption ? { caption: message.caption } : {}),
    };
  }
  if (decision.kind === "url") {
    const url = extractUrl(text);
    if (url) {
      return { ok: true, kind: "url", url, text };
    }
  }
  return { ok: true, kind: "text", text };
}

/**
 * Turns a target into the payload of the Core API request. An image that
 * does not fit the inline base64 budget is refused without spending any
 * subnet quota.
 */
export async function buildContent(
  deps: SigiHandlerDeps,
  target: VerificationTarget
): Promise<{ ok: true; content: VerifyContent } | { ok: false; message: string }> {
  if (!target.ok) {
    return { ok: false, message: target.message };
  }
  if (target.kind === "text") {
    if (target.text.trim().length < MIN_TEXT_LENGTH) {
      return {
        ok: false,
        message: "There is too little text for me to check. Please send a longer message.",
      };
    }
    return { ok: true, content: { text: target.text } };
  }
  if (target.kind === "url") {
    return { ok: true, content: { url: target.url, text: target.text } };
  }

  const bytes = await deps.downloadFile(target.file);
  const mime = target.file.mime_type ?? "image/jpeg";
  const payload = buildImagePayload(bytes, mime);
  if (!payload.ok) {
    return { ok: false, message: payload.message };
  }
  return {
    ok: true,
    content: {
      image: payload.payload,
      ...(target.caption ? { text: target.caption } : {}),
    },
  };
}

// ----------------------------------------------------------------- handlers

/**
 * Verifies a target and answers with the verdict card. The status message
 * is edited in place when the throttle allows it; otherwise the result is
 * sent as a new message.
 */
export async function verifyAndReply(
  deps: SigiHandlerDeps,
  ctx: SigiContext,
  target: VerificationTarget,
  callerId: string
): Promise<void> {
  let content: VerifyContent;
  try {
    const built = await buildContent(deps, target);
    if (!built.ok) {
      await ctx.reply.send(built.message);
      return;
    }
    content = built.content;
  } catch {
    await ctx.reply.send(
      "I could not download that file. Please try again with a smaller image."
    );
    return;
  }

  const status = await ctx.reply.send("🔎 Verifying with 5 Bittensor subnets…", {
    reply_parameters: { message_id: ctx.message.message_id },
  });

  let card: VerdictCard;
  try {
    card = await verifyWithCoreApi(deps.core, callerId, content);
  } catch {
    await ctx.reply.send(
      "I could not reach the verification service. Please try again in a moment.",
      { reply_parameters: { message_id: ctx.message.message_id } }
    );
    return;
  }

  const rendered = renderVerdictCard(card);
  const scope = {
    chatId: String(ctx.chat.id),
    verificationId: String(status.message_id),
  };
  if (deps.throttle.allow(scope, deps.now())) {
    try {
      await ctx.reply.editMessageText(ctx.chat.id, status.message_id, rendered.text, {
        reply_markup: rendered.keyboard,
      });
      return;
    } catch {
      // The status message cannot be edited (it was deleted, or Telegram
      // refused the edit), so the verdict is sent as a new message instead
      // of being lost.
    }
  }
  await ctx.reply.send(rendered.text, {
    reply_parameters: { message_id: ctx.message.message_id },
    reply_markup: rendered.keyboard,
  });
}

/**
 * The Core API accepts the caller id as `tg:<user_id>`, so the value must
 * consist of digits only. A group, supergroup or channel chat id is
 * negative and a channel post carries no sender at all, so the chat id is
 * used as a positive fallback.
 */
export function resolveCallerId(ctx: SigiContext): string {
  const senderId = ctx.from?.id;
  if (senderId !== undefined) return String(Math.abs(senderId));
  return String(Math.abs(ctx.chat.id));
}

/** `/verify` — verifies the argument, the replied message, or nothing. */
export async function handleVerifyCommand(
  deps: SigiHandlerDeps,
  ctx: SigiContext,
  args?: string
): Promise<void> {
  const callerId = resolveCallerId(ctx);
  const trimmed = args?.trim();

  if (trimmed) {
    await verifyAndReply(
      deps,
      ctx,
      resolveTarget({ message_id: ctx.message.message_id, text: trimmed }),
      callerId
    );
    return;
  }

  const replied = ctx.message.reply_to_message;
  if (replied) {
    await verifyAndReply(deps, ctx, resolveTarget(replied), callerId);
    return;
  }

  await ctx.reply.send(
    "Send me a text, a link or an image to check — or reply to a message with /verify."
  );
}

/** `/quota` — shows the personal quota of the caller. */
export async function handleQuotaCommand(
  deps: SigiHandlerDeps,
  ctx: SigiContext
): Promise<void> {
  const callerId = resolveCallerId(ctx);
  try {
    const quota = await fetchQuotaWithCoreApi(deps.core, callerId);
    await ctx.reply.send(renderQuota(quota));
  } catch {
    await ctx.reply.send(
      "I could not reach the verification service. Please try again in a moment."
    );
  }
}

/** `/autoguard on|off` — only a group admin may change the state. */
export async function handleAutoguardCommandMessage(
  deps: SigiHandlerDeps,
  ctx: SigiContext,
  args?: string
): Promise<void> {
  // In a group Telegram appends `@botname` to the command, so the argument
  // is taken from `ctx.match` when it is available and parsed as a
  // `/autoguard …` line otherwise.
  const command = parseAutoguardCommand(
    args === undefined ? ctx.message.text ?? "" : `/autoguard ${args}`
  );
  if (!command) {
    await ctx.reply.send(AUTOGUARD_MESSAGES.invalid);
    return;
  }

  const userId = ctx.from?.id;
  if (userId === undefined) {
    // A channel post has no sender, so nobody can be an admin of it.
    await ctx.reply.send(AUTOGUARD_MESSAGES.not_admin);
    return;
  }

  let outcome: Awaited<ReturnType<typeof handleAutoguardCommand>>;
  try {
    outcome = await handleAutoguardCommand({
      chatId: String(ctx.chat.id),
      userId: String(userId),
      command,
      chatType: ctx.chat.type as "group" | "supergroup" | "private",
      telegram: { getChatMember: deps.getChatMember },
      api: deps.api,
    });
  } catch {
    await ctx.reply.send(
      "I could not check the admin rights of this group. Please try again in a moment."
    );
    return;
  }

  await ctx.reply.send(outcome.reply);
}

/**
 * Picks the username the Bot answers to.
 *
 * The username Telegram reports wins over the configured one, so a mention
 * is detected even when the environment variable is missing or outdated.
 */
export function resolveBotUsername(
  reported: string | undefined,
  configured: string
): string {
  return (reported ?? configured).toLowerCase();
}

/**
 * Escapes the characters of a Telegram username, so it can be used in a
 * regular expression as it is.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The pattern that matches a mention of the Bot.
 *
 * The username must not be part of a longer word (`@sigiverifybot` is not
 * `@sigiverifybot_helper`) and must not be preceded by a word character, so an
 * e-mail address does not address the Bot.
 */
function mentionPattern(username: string): RegExp {
  return new RegExp(`(?<![\\w@])@${escapeRegExp(username)}(?![\\w])`, "gi");
}

function mentionsBot(message: SigiMessage, username: string): boolean {
  const text = `${message.text ?? ""} ${message.caption ?? ""}`;
  return mentionPattern(username).test(text);
}

/**
 * Removes the Bot mention from the text, so the remaining words can be
 * checked on their own.
 */
function stripMention(text: string, username: string): string {
  return text.replace(mentionPattern(username), "").trim();
}

function isReplyToBot(message: SigiMessage, username: string): boolean {
  const replied = message.reply_to_message;
  if (!replied) return false;
  const author = replied.from;
  if (!author) return false;
  return author.username?.toLowerCase() === username.toLowerCase();
}

/**
 * Picks what a group message asks for.
 *
 * A message that only mentions the Bot (`@SigiVerifyBot` as a reply) asks about
 * the message it replies to; a message that carries content of its own is
 * verified on that content.
 */
export function resolveAddressedTarget(
  message: SigiMessage,
  username: string
): VerificationTarget {
  const rawText = message.text ?? message.caption ?? "";
  const withoutMention = stripMention(rawText, username);
  const hasOwnContent =
    Boolean(message.photo?.length) ||
    Boolean(message.document) ||
    withoutMention.length > 0;

  if (!hasOwnContent && message.reply_to_message) {
    return resolveTarget(message.reply_to_message);
  }
  // The mention itself is not part of the claim, so it is stripped before
  // the content is verified.
  return resolveTarget({
    ...message,
    text: message.text ? withoutMention : message.text,
    caption: message.caption ? withoutMention : message.caption,
  });
}

/**
 * True when the message is one of the Bot's own commands.
 *
 * A message that merely starts with a slash is not a command of the Bot —
 * a scam in a group often reads like one — so only the commands the Bot
 * answers are skipped.
 */
export function isBotCommand(text: string): boolean {
  const first = text.trim().split(/\s+/)[0] ?? "";
  const command = first.split("@")[0].toLowerCase();
  return BOT_COMMANDS.includes(command);
}

/**
 * The message flow: a direct message is always verified, a group message is
 * verified when the Bot is mentioned or replied to, and otherwise it goes
 * through Auto-Guard.
 */
export async function handleIncomingMessage(
  deps: SigiHandlerDeps,
  ctx: SigiContext
): Promise<void> {
  const message = ctx.message;
  if (!message || ctx.from?.is_bot) return;

  const rawText = message.text ?? message.caption ?? "";
  const isGroup = ctx.chat.type === "group" || ctx.chat.type === "supergroup";
  // In a direct message a leading slash means the user typed a command, so
  // it is not a claim. In a group a scam often reads like a command, so
  // only the commands the Bot answers itself are skipped and the rest goes
  // through Auto-Guard.
  if (isGroup ? isBotCommand(rawText) : rawText.trim().startsWith("/")) return;

  const addressed =
    mentionsBot(message, deps.botUsername) ||
    isReplyToBot(message, deps.botUsername);

  if (!isGroup || addressed) {
    await verifyAndReply(
      deps,
      ctx,
      isGroup
        ? resolveAddressedTarget(message, deps.botUsername)
        : resolveTarget(message),
      resolveCallerId(ctx)
    );
    return;
  }

  await runAutoguard(deps, ctx);
}

/**
 * Wraps the Auto-Guard API so the state of the group is read once per
 * pass: the image pre-check and the scan ask for the same state.
 */
function withCachedGroupState(api: AutoguardApi): AutoguardApi {
  const cache = new Map<string, Promise<AutoguardGroupState>>();
  return {
    ...api,
    getGroupState(chatId, callerId) {
      const key = `${chatId}:${callerId}`;
      let state = cache.get(key);
      if (!state) {
        state = api.getGroupState(chatId, callerId);
        cache.set(key, state);
      }
      return state;
    },
  };
}

/**
 * Auto-Guard pass over a group message (issue #17): the local, `$0` check
 * decides whether the Core API is asked at all, and only a `DANGER` verdict
 * produces a warning in the group.
 */
async function runAutoguard(
  deps: SigiHandlerDeps,
  ctx: SigiContext
): Promise<void> {
  const chatId = String(ctx.chat.id);
  const authorId = resolveCallerId(ctx);
  const target = resolveTarget(ctx.message);
  if (!target.ok) return;

  const api = withCachedGroupState(deps.api);

  // An image always escalates, so it is only downloaded when the group
  // actually opted in — otherwise every picture would cost a download.
  if (target.kind === "image") {
    let enabled = false;
    try {
      enabled = (await api.getGroupState(chatId, authorId)).enabled;
    } catch {
      return;
    }
    if (!enabled) return;
  }

  let built: Awaited<ReturnType<typeof buildContent>>;
  try {
    built = await buildContent(deps, target);
  } catch {
    return;
  }
  if (!built.ok) return;

  // The group only hears about a `DANGER` verdict, so a failure of the
  // Core API stays silent instead of posting an error into the chat.
  let outcome: Awaited<ReturnType<typeof runAutoguardScan>>;
  try {
    outcome = await runAutoguardScan({
      chatId,
      authorId,
      content: built.content,
      api,
      scan: deps.scanner,
    });
  } catch {
    return;
  }

  if (outcome.action === "scanned" && outcome.alert) {
    await ctx.reply.send(outcome.alert, {
      reply_parameters: { message_id: ctx.message.message_id },
    });
  }
}

// --------------------------------------------------------------------- bot

export interface SigiBotOptions {
  coreApiUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  botUsername?: string;
  now?: () => number;
}

export function createBot(botToken: string, options: SigiBotOptions = {}) {
  const bot = new Bot(botToken);
  const core: CoreApiClientOptions = {
    baseUrl: options.coreApiUrl ?? coreApiUrl,
    apiKey: options.apiKey ?? internalBotApiKey,
    fetchImpl: options.fetchImpl,
  };
  const username = (options.botUsername ?? botUsername).toLowerCase();
  // The username Telegram reports wins over the configured one, so a
  // mention is detected even when the environment variable is missing or
  // outdated. The lookup happens once and is then reused.
  let reportedUsername: Promise<string> | undefined;
  const resolveUsername = (): Promise<string> => {
    reportedUsername ??= bot.api
      .getMe()
      .then((me) => resolveBotUsername(me.username, username))
      .catch(() => username);
    return reportedUsername;
  };
  const deps: SigiHandlerDeps = {
    core,
    api: createAutoguardApi(core),
    scanner: createCoreApiScanner(core),
    throttle: new StatusEditThrottle(),
    now: options.now ?? (() => Date.now()),
    botUsername: username,
    downloadFile: async (file) => {
      const handle = await bot.api.getFile(file.file_id);
      if (!handle.file_path) {
        throw new Error("Telegram did not return a file path");
      }
      const response = await fetch(
        `https://api.telegram.org/file/bot${botToken}/${handle.file_path}`
      );
      if (!response.ok) {
        throw new Error(`Download failed with status ${response.status}`);
      }
      return new Uint8Array(await response.arrayBuffer());
    },
    getChatMember: async (chatId, userId) =>
      bot.api.getChatMember(chatId, userId),
  };

  const contextOf = (ctx: {
    message?: unknown;
    chat: { id: number; type: string };
    from?: { id: number; username?: string; is_bot?: boolean };
    reply: (text: string, other?: never) => Promise<unknown>;
  }): SigiContext => ({
    message: ctx.message as SigiMessage,
    chat: ctx.chat,
    from: ctx.from,
    reply: {
      send: (text, replyOptions) =>
        ctx.reply(text, replyOptions as never) as Promise<{ message_id: number }>,
      editMessageText: async (chatId, messageId, text, replyOptions) => {
        await bot.api.editMessageText(
          chatId,
          messageId,
          text,
          replyOptions as never
        );
      },
    },
  });

  bot.command("start", async (ctx) => {
    // The handle Telegram reports wins over the configured one, so the
    // welcome message never names a handle the Bot does not answer to.
    // `bot.botInfo` is filled by `bot.init()` before the first update
    // arrives, so the welcome message needs no extra round trip.
    const mention = `@${bot.botInfo?.username ?? (await resolveUsername())}`;
    await ctx.reply(
      "Sigi verifies images, text claims, and links using 5 Bittensor subnets.\n" +
        `Send me any image, text, or URL here, or reply with ${mention} in a group.`
    );
  });

  bot.command("verify", async (ctx) => {
    await handleVerifyCommand(
      deps,
      { ...contextOf(ctx), message: ctx.message as SigiMessage },
      ctx.match
    );
  });

  bot.command("quota", async (ctx) => {
    await handleQuotaCommand(deps, {
      ...contextOf(ctx),
      message: ctx.message as SigiMessage,
    });
  });

  bot.command("autoguard", async (ctx) => {
    await handleAutoguardCommandMessage(
      deps,
      { ...contextOf(ctx), message: ctx.message as SigiMessage },
      ctx.match
    );
  });

  bot.on("message", async (ctx) => {
    if (!ctx.message) return;
    await handleIncomingMessage(
      {
        ...deps,
        botUsername: await resolveUsername(),
      },
      {
        ...contextOf(ctx),
        message: ctx.message as SigiMessage,
      }
    );
  });

  // A handler that throws must not take the Bot down: grammY's default
  // error handler stops the polling and rethrows, which would end the
  // process on the first Telegram hiccup.
  bot.catch((error) => {
    logBotError(error);
  });

  return bot;
}

/**
 * Reports a Bot error without rethrowing it.
 *
 * The error handler of the Bot is the last line of defence: it keeps the
 * polling alive, so it must not throw itself.
 */
export function logBotError(error: unknown): void {
  console.error("SigiBot error:", error);
}

if (token && process.env.NODE_ENV !== "test") {
  const bot = createBot(token);
  // The polling must not reject into the process: a network error would
  // otherwise end the Bot for good.
  void bot.start().catch((error: unknown) => {
    console.error("SigiBot polling stopped:", error);
  });
}
