import type { Context } from "hono";
import {
  AutoguardGroupStateSchema,
  AutoguardGroupUpdateSchema,
  AutoguardScanQuotaSchema,
  type AutoguardGroupState,
  type AutoguardScanQuota,
} from "@sigi/shared-types";

import type { SqliteStore } from "./db/sqlite.js";
import {
  AuthError,
  authenticateRequest,
  type AuthConfig,
  type AuthContext,
} from "./security/auth.js";

/**
 * Auto-Guard HTTP surface (SPEC 3.2.5 / issue #17).
 *
 * The Telegram Bot never touches SQLite directly: it toggles the opt-in
 * flag and consumes the daily escalation budget through these endpoints,
 * which are backed by the `autoguard_groups` table.
 */

/** Raised for a malformed request; mapped to `400 INVALID_PAYLOAD`. */
export class InvalidPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPayloadError";
  }
}

/** Telegram chat ids are numeric; supergroup ids are negative. */
const CHAT_ID_PATTERN = /^-?\d{1,20}$/;

export interface AutoguardRouteDeps {
  store: SqliteStore;
  authConfig: AuthConfig;
  remoteAddress?: string | null;
}

/**
 * Only the trusted Bot may read or change Auto-Guard state: the group
 * opt-in flag and the daily escalation budget are internal bookkeeping.
 */
function requireInternalBot(c: Context, deps: AutoguardRouteDeps): AuthContext {
  const auth = authenticateRequest({
    headers: c.req.raw.headers,
    config: deps.authConfig,
    remoteAddress: deps.remoteAddress ?? null,
  });
  if (auth.tier !== "internal_bot") {
    throw new AuthError(
      "UNAUTHORIZED",
      "Auto-Guard endpoints require the internal bot key"
    );
  }
  return auth;
}

function chatIdOf(c: Context): string {
  const chatId = c.req.param("chatId") ?? "";
  if (!CHAT_ID_PATTERN.test(chatId)) {
    throw new InvalidPayloadError("chat_id must be a numeric Telegram chat id");
  }
  return chatId;
}

/**
 * Current opt-in state of a group. A group that never opted in is reported
 * as disabled, so the Bot does not need a separate "does it exist" call.
 */
export function handleAutoguardGroupState(
  c: Context,
  deps: AutoguardRouteDeps
): AutoguardGroupState {
  requireInternalBot(c, deps);
  const chatId = chatIdOf(c);

  const state =
    deps.store.getAutoguardGroup(chatId) ??
    ({
      chat_id: chatId,
      enabled: false,
      enabled_by_user_id: "",
      window_date: deps.store.currentWindowDate(),
      scan_count: 0,
    } satisfies AutoguardGroupState);

  const parsed = AutoguardGroupStateSchema.parse(state);
  return parsed;
}

/**
 * Opt-in toggle. The Bot only calls this after it verified the requesting
 * user is a group admin via `getChatMember` (SPEC 3.2.5).
 */
export async function handleAutoguardGroupUpdate(
  c: Context,
  deps: AutoguardRouteDeps
): Promise<AutoguardGroupState> {
  requireInternalBot(c, deps);
  const chatId = chatIdOf(c);

  const rawBody = await c.req.json().catch(() => null);
  const parsed = AutoguardGroupUpdateSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new InvalidPayloadError(
      parsed.error.issues[0]?.message ?? "Invalid Auto-Guard payload"
    );
  }

  const state = deps.store.setAutoguardGroup(
    chatId,
    parsed.data.enabled,
    parsed.data.enabled_by_user_id
  );
  return AutoguardGroupStateSchema.parse(state);
}

/**
 * Consumes one slot of the 15 escalated scans/group/day budget. The
 * counter is incremented atomically, so a group can never exceed its cap.
 */
export function handleAutoguardScanConsume(
  c: Context,
  deps: AutoguardRouteDeps
): AutoguardScanQuota {
  requireInternalBot(c, deps);
  const chatId = chatIdOf(c);

  const result = deps.store.consumeAutoguardScan(chatId);
  return AutoguardScanQuotaSchema.parse(result);
}
