import { randomUUID } from "node:crypto";
import {
  AutoguardGroupStateSchema,
  AutoguardScanQuotaSchema,
  VerdictCardSchema,
  evaluateLocalScamRules,
  type AutoguardGroupState,
  type AutoguardScanQuota,
  type VerdictStatus,
} from "@sigi/shared-types";

import type { ImagePayload } from "./media.js";

/**
 * Auto-Guard engine for the Telegram Bot (SPEC 3.2.5 / issue #17).
 *
 * Tiered escalation:
 *  1. the local, `$0` scam heuristics run first and never touch a subnet,
 *  2. the Core API is only asked when the local risk is `>= 0.50` or the
 *     message carries a URL or an image,
 *  3. a group alert is posted only when the verdict is `DANGER`.
 *
 * The group state and the `15 escalated scans/group/day` budget live in the
 * Core API (`autoguard_groups` in SQLite), never in the Bot process.
 */

/**
 * Local risk score from which a message is escalated to the Core API.
 *
 * The daily budget (15 escalated scans per group per day) is enforced by
 * the Core API, so the Bot never keeps its own copy of that limit.
 */
export const LOCAL_ESCALATION_THRESHOLD = 0.5;

/** Shortest text the Core API accepts for a text verification. */
const MIN_TEXT_LENGTH = 3;

/** Longest text the Core API accepts for a text verification. */
const MAX_TEXT_LENGTH = 4000;

/** Longest URL the Core API accepts for a URL verification. */
const MAX_URL_LENGTH = 2048;

const URL_PATTERN = /\bhttps?:\/\/\S+/i;

/** Telegram chat member statuses that may change the Auto-Guard state. */
export const GROUP_ADMIN_STATUSES = ["creator", "administrator"] as const;

export function isGroupAdmin(status: string): boolean {
  return (GROUP_ADMIN_STATUSES as readonly string[]).includes(status);
}

// ------------------------------------------------------------------ ports

/** Minimal slice of the Telegram Bot API the engine depends on. */
export interface TelegramChatMemberGate {
  getChatMember(chatId: number, userId: number): Promise<{ status: string }>;
}

/** Auto-Guard persistence, served by the Core API. */
export interface AutoguardApi {
  getGroupState(chatId: string, callerId: string): Promise<AutoguardGroupState>;
  setGroupState(
    chatId: string,
    enabled: boolean,
    enabledByUserId: string,
    callerId: string
  ): Promise<AutoguardGroupState>;
  consumeScan(chatId: string, callerId: string): Promise<AutoguardScanQuota>;
}

/** Content of a message that Auto-Guard may escalate. */
export interface AutoguardContent {
  text?: string;
  url?: string;
  image?: ImagePayload;
}

/** The part of a verdict card the group alert needs. */
export interface VerdictSummary {
  status: VerdictStatus;
  headline: string;
  reasons: string[];
}

/** Escalates one message to the Core API and returns its verdict. */
export type AutoguardScanner = (
  content: AutoguardContent,
  callerId: string
) => Promise<VerdictSummary>;

// -------------------------------------------------------------- decisions

export interface EscalationDecision {
  escalate: boolean;
  riskScore: number;
  matchedRules: string[];
  reason: "local_only" | "risk" | "url" | "image";
}

/**
 * True when the content can be handed to the Core API at all: an image, a
 * link or a text long enough for a text verification. Anything shorter is
 * not worth an escalation.
 */
export function isScannable(content: AutoguardContent): boolean {
  if (content.image) return true;
  const text = (content.text ?? "").trim();
  if (text.length >= MIN_TEXT_LENGTH) return true;
  return (content.url ?? "").trim().length >= MIN_TEXT_LENGTH;
}

/**
 * Decides whether a message is worth a subnet call. The local check is
 * free, so it runs first and never consumes the daily escalation budget.
 */
export function decideEscalation(content: AutoguardContent): EscalationDecision {
  const text = content.text ?? "";
  const local = evaluateLocalScamRules(text);
  const matchedRules = local.matchedRules;

  const hasUrl = Boolean(content.url) || URL_PATTERN.test(text);
  const hasImage = Boolean(content.image);

  if (hasImage) {
    return {
      escalate: true,
      riskScore: local.riskScore,
      matchedRules,
      reason: "image",
    };
  }
  if (hasUrl) {
    return {
      escalate: true,
      riskScore: local.riskScore,
      matchedRules,
      reason: "url",
    };
  }
  if (local.riskScore >= LOCAL_ESCALATION_THRESHOLD) {
    return {
      escalate: true,
      riskScore: local.riskScore,
      matchedRules,
      reason: "risk",
    };
  }
  if (!isScannable(content)) {
    return {
      escalate: false,
      riskScore: local.riskScore,
      matchedRules,
      reason: "local_only",
    };
  }
  return {
    escalate: false,
    riskScore: local.riskScore,
    matchedRules,
    reason: "local_only",
  };
}

// ----------------------------------------------------------------- command

export const AUTOGUARD_MESSAGES = {
  not_admin:
    "Only group admins can turn Auto-Guard on or off. Ask an admin to run /autoguard on.",
  not_a_group: "Auto-Guard only works in group chats.",
  enabled:
    "Auto-Guard is ON for this group. I check messages for scam links and warn the group when the risk is high.",
  disabled: "Auto-Guard is OFF for this group.",
  invalid: "Usage: /autoguard on | /autoguard off",
} as const;

export type AutoguardCommand = "on" | "off";

/** Parses the `/autoguard` argument; `null` means "not a valid command". */
export function parseAutoguardCommand(text: string): AutoguardCommand | null {
  const argument = text.trim().split(/\s+/)[1]?.toLowerCase();
  return argument === "on" || argument === "off" ? argument : null;
}

export interface AutoguardCommandInput {
  chatId: string;
  userId: string;
  command: AutoguardCommand;
  /** Telegram chat type; Auto-Guard only exists in groups. */
  chatType?: "group" | "supergroup" | "private";
  telegram: TelegramChatMemberGate;
  api: AutoguardApi;
}

export interface AutoguardCommandOutcome {
  /** `true` when the opt-in state was actually written. */
  applied: boolean;
  enabled: boolean;
  reply: string;
}

/**
 * Handles `/autoguard on|off`. Only a group admin may change the state:
 * the check goes through `getChatMember`, so a non-admin never reaches the
 * Core API.
 */
export async function handleAutoguardCommand(
  input: AutoguardCommandInput
): Promise<AutoguardCommandOutcome> {
  if (input.chatType && input.chatType !== "group" && input.chatType !== "supergroup") {
    return {
      applied: false,
      enabled: false,
      reply: AUTOGUARD_MESSAGES.not_a_group,
    };
  }

  const member = await input.telegram.getChatMember(
    Number(input.chatId),
    Number(input.userId)
  );
  if (!isGroupAdmin(member.status)) {
    return {
      applied: false,
      enabled: false,
      reply: AUTOGUARD_MESSAGES.not_admin,
    };
  }

  const state = await input.api.setGroupState(
    input.chatId,
    input.command === "on",
    input.userId,
    input.userId
  );

  return {
    applied: true,
    enabled: state.enabled,
    reply: state.enabled
      ? AUTOGUARD_MESSAGES.enabled
      : AUTOGUARD_MESSAGES.disabled,
  };
}

// -------------------------------------------------------------------- scan

export interface AutoguardScanInput {
  chatId: string;
  /** Telegram user id of the message author; their quota bucket is charged. */
  authorId: string;
  content: AutoguardContent;
  api: AutoguardApi;
  scan: AutoguardScanner;
}

export type AutoguardScanOutcome =
  | { action: "disabled" }
  | { action: "local_only"; riskScore: number }
  | { action: "quota_exhausted"; remaining: number }
  | {
      action: "scanned";
      status: VerdictStatus;
      riskScore: number;
      alert: string | null;
    };

/**
 * Runs one Auto-Guard pass over a group message.
 *
 * The daily budget is only consumed when the message is actually escalated,
 * and a group alert is produced only for a `DANGER` verdict.
 */
export async function runAutoguardScan(
  input: AutoguardScanInput
): Promise<AutoguardScanOutcome> {
  const state = await input.api.getGroupState(input.chatId, input.authorId);
  if (!state.enabled) {
    return { action: "disabled" };
  }

  const decision = decideEscalation(input.content);
  if (!decision.escalate) {
    return { action: "local_only", riskScore: decision.riskScore };
  }

  const quota = await input.api.consumeScan(input.chatId, input.authorId);
  if (!quota.allowed) {
    return { action: "quota_exhausted", remaining: quota.remaining };
  }

  const verdict = await input.scan(input.content, input.authorId);
  const alert = verdict.status === "DANGER" ? formatAlert(verdict) : null;

  return {
    action: "scanned",
    status: verdict.status,
    riskScore: decision.riskScore,
    alert,
  };
}

/** Renders the group warning; only a `DANGER` verdict produces one. */
export function formatAlert(verdict: VerdictSummary): string {
  const reasons = verdict.reasons.join("; ");
  return `Auto-Guard: scam risk detected. ${verdict.headline}${
    reasons ? ` (${reasons})` : ""
  }`;
}

// -------------------------------------------------------------- Core API

export interface AutoguardApiOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

/** Raised when the Core API rejects or cannot serve an Auto-Guard call. */
export class AutoguardApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutoguardApiError";
  }
}

function callerHeader(callerId: string): string {
  return `tg:${callerId}`;
}

async function requestJson(
  options: AutoguardApiOptions,
  path: string,
  init: { method: string; callerId: string; body?: unknown }
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = new Headers();
  headers.set("x-api-key", options.apiKey);
  headers.set("x-caller-id", callerHeader(init.callerId));
  if (init.body !== undefined) {
    headers.set("content-type", "application/json");
  }

  const base = options.baseUrl.replace(/\/+$/, "");
  const response = await fetchImpl(`${base}${path}`, {
    method: init.method,
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

  if (!response.ok) {
    throw new AutoguardApiError(
      `Core API request to ${path} failed with status ${response.status}`
    );
  }
  return response.json();
}

/**
 * Auto-Guard client for the Core API. The Bot never opens SQLite itself:
 * the Core API owns the `autoguard_groups` table and the daily counter.
 */
export function createAutoguardApi(options: AutoguardApiOptions): AutoguardApi {
  const groupPath = (chatId: string) =>
    `/v1/autoguard/groups/${encodeURIComponent(chatId)}`;

  return {
    async getGroupState(chatId, callerId) {
      const body = await requestJson(options, groupPath(chatId), {
        method: "GET",
        callerId,
      });
      return AutoguardGroupStateSchema.parse(body);
    },
    async setGroupState(chatId, enabled, enabledByUserId, callerId) {
      const body = await requestJson(options, groupPath(chatId), {
        method: "PUT",
        callerId,
        body: { enabled, enabled_by_user_id: enabledByUserId },
      });
      return AutoguardGroupStateSchema.parse(body);
    },
    async consumeScan(chatId, callerId) {
      const body = await requestJson(options, `${groupPath(chatId)}/scans`, {
        method: "POST",
        callerId,
      });
      return AutoguardScanQuotaSchema.parse(body);
    },
  };
}

function buildVerifyRequest(content: AutoguardContent): Record<string, unknown> {
  const base = {
    request_id: randomUUID(),
    surface: "telegram",
    options: { private_mode_tee: false, language: "id" },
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
  // A link longer than the Core API accepts is sent as plain text, so the
  // scam guard still sees it instead of the request being rejected.
  const url = content.url;
  if (url && url.length <= MAX_URL_LENGTH) {
    return {
      ...base,
      content_type: "url",
      payload: { url, ...(text ? { text } : {}) },
    };
  }
  return {
    ...base,
    content_type: "text",
    payload: {
      text: (text ?? url ?? "").slice(0, MAX_TEXT_LENGTH),
    },
  };
}

/**
 * Scanner that escalates to the Core API `POST /v1/verify` and returns the
 * verdict summary Auto-Guard needs.
 */
export function createCoreApiScanner(
  options: AutoguardApiOptions
): AutoguardScanner {
  return async (content, callerId) => {
    const body = await requestJson(options, "/v1/verify", {
      method: "POST",
      callerId,
      body: buildVerifyRequest(content),
    });
    const card = VerdictCardSchema.parse(body);
    return {
      status: card.verdict.status,
      headline: card.verdict.headline,
      reasons: card.verdict.reasons,
    };
  };
}
