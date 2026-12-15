import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

/**
 * Three-tier authentication contract (SPEC 3.4):
 * - `internal_bot` trusts the server-to-server `X-Caller-Id` header (`tg:<user_id>`).
 * - `public_demo` ignores any client-supplied `X-Caller-Id` and keys rate limits
 *   strictly by `("public_demo", client_ip)`.
 * - `judge_or_byok` covers every other non-empty key. A key listed in
 *   `JUDGE_BYOK_API_KEYS` is an operator-issued secret, so it keeps an
 *   identity-bound bucket `("judge", sha256(api_key))`. Every other accepted
 *   key is chosen by the caller (bring-your-own-key), so it is keyed by
 *   `("byok", client_ip)`: a caller must not be able to choose which bucket
 *   its request is counted in, otherwise rotating the key would mint a fresh
 *   bucket on every rotation (#84).
 */
export type AuthTier = "internal_bot" | "public_demo" | "judge_or_byok";

export interface AuthConfig {
  internalBotApiKey: string;
  publicDemoApiKey: string;
  /**
   * Judge keys and BYOK keys share the `judge_or_byok` tier. A key listed here
   * is an operator-issued secret and keeps an identity-bound quota bucket;
   * every other accepted key is a caller-chosen BYOK key and is metered per
   * client IP (#84).
   */
  judgeByokApiKeys?: readonly string[];
  /** Number of trusted reverse proxies in front of the API (default 0). */
  trustedProxyHops?: number;
}

export interface AuthContext {
  tier: AuthTier;
  callerId: string;
  /** Key used in `rate_limit_hourly` / `quota_ledger`. */
  bucketKey: string;
  keyHash: string;
  clientIp: string;
}

export type HeaderSource =
  | Headers
  | Record<string, string | string[] | undefined>;

export type AuthErrorCode = "UNAUTHORIZED" | "INVALID_PAYLOAD";

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status: 401 | 400;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = code === "UNAUTHORIZED" ? 401 : 400;
  }
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const hops = Number.parseInt(env.TRUSTED_PROXY_HOPS ?? "0", 10);
  return {
    internalBotApiKey: (env.INTERNAL_BOT_API_KEY ?? "").trim(),
    publicDemoApiKey: (env.PUBLIC_DEMO_API_KEY ?? "").trim(),
    judgeByokApiKeys: (env.JUDGE_BYOK_API_KEYS ?? "")
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean),
    trustedProxyHops: Number.isFinite(hops) && hops > 0 ? hops : 0,
  };
}

function getHeader(source: HeaderSource, name: string): string | undefined {
  if (source instanceof Headers) {
    return source.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() !== lower) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function hashApiKey(apiKey: string): string {
  return sha256(apiKey).toString("hex");
}

/**
 * Constant-time API key comparison. Both inputs are hashed first so the
 * `timingSafeEqual` buffers always have the same length (32 bytes), which
 * avoids leaking key length through an exception or a length check.
 */
export function timingSafeKeyEquals(presented: string, expected: string): boolean {
  return timingSafeEqual(sha256(presented), sha256(expected));
}

function matchesAny(presented: string, expectedKeys: readonly string[]): boolean {
  let matched = false;
  // Deliberately no early exit: every configured key is compared in constant
  // time so the number of comparisons does not depend on which key matched.
  for (const expected of expectedKeys) {
    matched = timingSafeKeyEquals(presented, expected) || matched;
  }
  return matched;
}

function stripBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]")
    ? value.slice(1, -1)
    : value;
}

/** Normalize an address that may carry an IPv6 zone id, brackets, or a port. */
export function normalizeIpAddress(value: string | null | undefined): string | null {
  if (!value) return null;
  let candidate = value.trim();
  if (!candidate) return null;

  if (candidate.startsWith("[")) {
    const closing = candidate.indexOf("]");
    if (closing > 0) candidate = candidate.slice(1, closing);
  } else if (isIP(candidate) === 0) {
    const [address, port] = candidate.split(":");
    if (port !== undefined && /^\d+$/.test(port) && isIP(address) === 4) {
      candidate = address;
    }
  }

  const zoneIndex = candidate.indexOf("%");
  if (zoneIndex > 0) candidate = candidate.slice(0, zoneIndex);
  candidate = stripBrackets(candidate);

  if (isIP(candidate) === 0) return null;

  // Canonicalize IPv4-mapped IPv6 addresses to plain IPv4 so an attacker
  // cannot obtain a fresh rate-limit bucket by changing representation.
  if (candidate.toLowerCase().startsWith("::ffff:")) {
    const mapped = candidate.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }

  return candidate.toLowerCase();
}

/**
 * Extract the client IP without trusting spoofable headers unless the caller
 * explicitly declares how many reverse proxies sit in front of the API.
 *
 * With `trustedProxyHops = 1`, the rightmost `X-Forwarded-For` entry is used
 * (the value appended by our own proxy) and any attacker-supplied prefix is
 * ignored. With the default of 0, forwarding headers are never trusted.
 */
export function extractClientIp(options: {
  headers: HeaderSource;
  remoteAddress?: string | null;
  trustedProxyHops?: number;
}): string {
  const remote =
    normalizeIpAddress(options.remoteAddress) ?? "0.0.0.0";
  const hops = options.trustedProxyHops ?? 0;
  if (hops <= 0) return remote;

  const forwardedFor = getHeader(options.headers, "x-forwarded-for");
  if (forwardedFor) {
    const parts = forwardedFor
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const index = parts.length - hops;
    if (index >= 0) {
      const candidate = normalizeIpAddress(parts[index]);
      if (candidate) return candidate;
    }
  }

  const realIp = normalizeIpAddress(getHeader(options.headers, "x-real-ip"));
  return realIp ?? remote;
}

export function authenticateRequest(options: {
  headers: HeaderSource;
  config: AuthConfig;
  remoteAddress?: string | null;
}): AuthContext {
  const presented = getHeader(options.headers, "x-api-key")?.trim() ?? "";
  if (!presented) {
    throw new AuthError("UNAUTHORIZED", "Missing X-API-Key header");
  }

  const { config } = options;
  const clientIp = extractClientIp({
    headers: options.headers,
    remoteAddress: options.remoteAddress,
    trustedProxyHops: config.trustedProxyHops,
  });
  const keyHash = hashApiKey(presented);

  const internalMatch = timingSafeKeyEquals(
    presented,
    config.internalBotApiKey
  );
  const publicMatch = timingSafeKeyEquals(presented, config.publicDemoApiKey);
  const judgeMatch = matchesAny(presented, config.judgeByokApiKeys ?? []);

  if (internalMatch && config.internalBotApiKey.length > 0) {
    const callerId = getHeader(options.headers, "x-caller-id")?.trim() ?? "";
    if (!/^tg:\d{1,20}$/.test(callerId)) {
      throw new AuthError(
        "INVALID_PAYLOAD",
        "X-Caller-Id is required for internal_bot and must match tg:<user_id>"
      );
    }
    return {
      tier: "internal_bot",
      callerId,
      bucketKey: `internal_bot:${callerId}`,
      keyHash,
      clientIp,
    };
  }

  if (publicMatch && config.publicDemoApiKey.length > 0) {
    // The client-supplied X-Caller-Id is intentionally ignored here.
    return {
      tier: "public_demo",
      callerId: clientIp,
      bucketKey: `public_demo:${clientIp}`,
      keyHash,
      clientIp,
    };
  }

  if (judgeMatch) {
    // A key from `JUDGE_BYOK_API_KEYS` is an operator-issued secret, so the
    // key itself is the identity: the bucket follows the key, not the caller's
    // address. Only the operator can put a key on that list, so this bucket
    // cannot be minted by a caller rotating random keys.
    return {
      tier: "judge_or_byok",
      callerId: "judge",
      bucketKey: `judge:${keyHash}`,
      keyHash,
      clientIp,
    };
  }

  if (presented.length > 0) {
    // Bring-your-own-key: the caller chooses the key, so the key must not
    // choose the bucket. The bucket follows the client IP, which is what makes
    // rotating the key useless for escaping the quota (#84).
    return {
      tier: "judge_or_byok",
      callerId: "byok",
      bucketKey: `byok:${clientIp}`,
      keyHash,
      clientIp,
    };
  }

  throw new AuthError("UNAUTHORIZED", "Invalid X-API-Key");
}
