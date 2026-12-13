import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HeaderSource } from "./auth.js";
import { isHttpUrl } from "./ssrf.js";

export const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

export function securityHeaders(
  overrides: Readonly<Record<string, string>> = {}
): MiddlewareHandler {
  const headers = { ...DEFAULT_SECURITY_HEADERS, ...overrides };
  return async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(headers)) {
      c.header(name, value);
    }
  };
}

export interface CorsAllowlistOptions {
  allowedOrigins: readonly string[];
  allowMethods?: readonly string[];
  allowHeaders?: readonly string[];
  maxAgeSeconds?: number;
}

const DEFAULT_ALLOW_METHODS = ["GET", "POST", "OPTIONS"];
const DEFAULT_ALLOW_HEADERS = [
  "Content-Type",
  "X-API-Key",
  "X-Caller-Id",
  "Authorization",
  "MCP-Protocol-Version",
];

function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed || trimmed === "*" || trimmed === "null") {
    throw new Error(`Invalid CORS origin: ${origin}`);
  }
  if (/^chrome-extension:\/\/[^/?#]+$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid CORS origin: ${origin}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported CORS origin scheme: ${origin}`);
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`CORS origins must not contain a path: ${origin}`);
  }
  return url.origin;
}

export function resolveCorsOrigins(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const explicit = (env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const extension = env.CHROME_EXTENSION_ORIGIN?.trim();
  const web = env.SIGI_WEB_ORIGIN?.trim();
  return [
    ...new Set([
      ...explicit,
      ...(extension ? [extension] : []),
      ...(web ? [web] : []),
    ]),
  ];
}

/**
 * Strict CORS allowlist. Wildcards are rejected at construction time because
 * credentials travel in `X-API-Key` / `Authorization` headers.
 */
export function corsAllowlist(
  options: CorsAllowlistOptions
): MiddlewareHandler {
  const origins = new Set(options.allowedOrigins.map(normalizeOrigin));
  const allowMethods = options.allowMethods ?? DEFAULT_ALLOW_METHODS;
  const allowHeaders = options.allowHeaders ?? DEFAULT_ALLOW_HEADERS;
  const maxAge = options.maxAgeSeconds ?? 600;

  return async (c, next) => {
    const origin = c.req.header("origin");
    if (!origin) return next();

    const normalized = (() => {
      try {
        return normalizeOrigin(origin);
      } catch {
        return null;
      }
    })();

    if (normalized === null || !origins.has(normalized)) {
      if (c.req.method === "OPTIONS") {
        return c.json(
          {
            error: {
              code: "UNAUTHORIZED",
              message: "Origin is not in the CORS allowlist",
            },
          },
          403
        );
      }
      return next();
    }

    if (c.req.method === "OPTIONS") {
      c.header("Access-Control-Allow-Origin", normalized);
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Methods", allowMethods.join(", "));
      c.header("Access-Control-Allow-Headers", allowHeaders.join(", "));
      c.header("Access-Control-Max-Age", String(maxAge));
      return c.body(null, 204);
    }

    c.header("Access-Control-Allow-Origin", normalized);
    c.header("Vary", "Origin");
    c.header("Access-Control-Expose-Headers", "Retry-After");
    await next();
  };
}

/** Hard raw-body caps (SPEC 9.1 / Issue #24). */
export const BODY_SIZE_LIMITS: Readonly<Record<string, number>> = {
  "/v1/verify": 6 * 1024 * 1024,
  "/mcp": 64 * 1024,
};

export function bodySizeGuard(
  limits: Readonly<Record<string, number>> = BODY_SIZE_LIMITS
): MiddlewareHandler {
  const guards = new Map<string, MiddlewareHandler>();
  for (const [path, maxSize] of Object.entries(limits)) {
    guards.set(
      path,
      bodyLimit({
        maxSize,
        onError: (c) =>
          c.json(
            {
              error: {
                code: "MEDIA_TOO_LARGE",
                message: `Request body exceeds the ${maxSize} byte limit`,
              },
            },
            413
          ),
      })
    );
  }

  return async (c, next) => {
    const guard = guards.get(c.req.path);
    if (!guard || c.req.method === "GET" || c.req.method === "OPTIONS") {
      return next();
    }
    return guard(c, next);
  };
}

export const MAINTENANCE_MODE_ENV = "SIGI_MAINTENANCE_MODE";

/**
 * Emergency kill-switch: when `SIGI_MAINTENANCE_MODE=true`, every API route
 * returns 503 without touching upstream subnets. `/health` stays reachable so
 * external probes can distinguish maintenance from a crash.
 *
 * The env is read per request so flipping the flag at runtime halts upstream
 * spend immediately, without a restart.
 */
export function maintenanceKillSwitch(
  env: NodeJS.ProcessEnv = process.env,
  options: { exemptPaths?: readonly string[] } = {}
): MiddlewareHandler {
  const exempt = new Set(options.exemptPaths ?? ["/health"]);
  return async (c, next) => {
    if (env[MAINTENANCE_MODE_ENV] !== "true" || exempt.has(c.req.path)) {
      return next();
    }
    c.header("Retry-After", "60");
    return c.json(
      {
        error: {
          code: "MAINTENANCE_MODE",
          message: "Sigi is temporarily unavailable for maintenance.",
        },
      },
      503
    );
  };
}

export const REDACTED = "[REDACTED]";

const SENSITIVE_FIELD_NAMES = new Set([
  "x-api-key",
  "api_key",
  "apikey",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "media_base64",
  "media_base64_url",
  "seed_phrase",
  "private_key",
]);

const PRIVATE_TEE_PAYLOAD_KEYS = new Set(["payload", "text", "media_base64"]);
const MAX_REDACT_DEPTH = 8;

export interface RedactOptions {
  /** Literal secrets to scrub from any string value. */
  secrets?: readonly string[];
  /** Force private-mode payload redaction even without the request flag. */
  privateModeTee?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsPrivateModeFlag(value: unknown, depth = 0): boolean {
  if (depth > MAX_REDACT_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.some((entry) => containsPrivateModeFlag(entry, depth + 1));
  }
  if (!isRecord(value)) return false;
  if (value.private_mode_tee === true) return true;
  return Object.values(value).some((entry) =>
    containsPrivateModeFlag(entry, depth + 1)
  );
}

function scrubString(value: string, secrets: readonly string[]): string {
  let output = value;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    output = output.split(secret).join(REDACTED);
  }
  return output.replace(
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    `Bearer ${REDACTED}`
  );
}

function redactValue(
  value: unknown,
  secrets: readonly string[],
  privateMode: boolean,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (depth > MAX_REDACT_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return scrubString(value, secrets);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message, secrets),
    };
  }
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((entry) =>
      redactValue(entry, secrets, privateMode, depth + 1, seen)
    );
  }

  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    const normalizedKey = key.toLowerCase();
    if (SENSITIVE_FIELD_NAMES.has(normalizedKey)) {
      output[key] = REDACTED;
      continue;
    }
    if (privateMode && PRIVATE_TEE_PAYLOAD_KEYS.has(normalizedKey)) {
      output[key] = REDACTED;
      continue;
    }
    output[key] = redactValue(
      entry,
      secrets,
      privateMode,
      depth + 1,
      seen
    );
  }
  return output;
}

/**
 * Scrub a log payload: header secrets, `media_base64`, bearer tokens, any
 * supplied literal secret, and every payload field of a `private_mode_tee`
 * request (zero-retention logging guard).
 */
export function redactForLog(
  value: unknown,
  options: RedactOptions = {}
): unknown {
  const secrets = options.secrets ?? [];
  const privateMode =
    options.privateModeTee ?? containsPrivateModeFlag(value);
  return redactValue(value, secrets, privateMode, 0, new WeakSet());
}

export function redactHeadersForLog(
  headers: HeaderSource,
  secrets: readonly string[] = []
): Record<string, string> {
  const entries: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      entries[key] = value;
    });
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      entries[key] = Array.isArray(value) ? value.join(", ") : value;
    }
  }
  return redactForLog(entries, { secrets }) as Record<string, string>;
}

/** `VerdictCard.sources[].url` must be http(s) only (blocks javascript:/data:). */
export function isSafeSourceUrl(value: string): boolean {
  return isHttpUrl(value);
}

export function filterSafeSourceUrls<T extends { url: string }>(
  sources: readonly T[]
): T[] {
  return sources.filter((source) => isSafeSourceUrl(source.url));
}
