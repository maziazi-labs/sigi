import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  ErrorResponseSchema,
  HealthResponseSchema,
  QuotaResponseSchema,
  VerdictCardSchema,
  VerifyRequestSchema,
  type ErrorCode,
  type ErrorResponse,
} from "@sigi/shared-types";

import { SqliteStore } from "./db/sqlite.js";
import {
  InvalidPayloadError,
  handleAutoguardGroupState,
  handleAutoguardGroupUpdate,
  handleAutoguardScanConsume,
} from "./autoguardRoute.js";
import { handleMcpRequest } from "./mcpRoute.js";
import {
  Orchestrator,
  PrivateTeeTextOnlyError,
  loadAdapterConfigs,
} from "./orchestrator.js";
import { PrivateTeeUnavailableError } from "./subnets/targon.js";
import {
  AuthError,
  authenticateRequest,
  loadAuthConfig,
  type AuthConfig,
  type AuthContext,
} from "./security/auth.js";
import { CircuitBreakerRegistry } from "./security/circuitBreaker.js";
import {
  bodySizeGuard,
  maintenanceKillSwitch,
  securityHeaders,
} from "./security/headers.js";
import {
  GlobalDailyCapError,
  QuotaExceededError,
  loadDailyCaps,
  type MeteredSubnetId,
} from "./security/rateLimit.js";
import {
  MediaFetchError,
  MediaTooLargeError,
  SsrfBlockedError,
  UnsupportedMediaTypeError,
} from "./security/ssrf.js";

export interface Runtime {
  store: SqliteStore;
  orchestrator: Orchestrator;
  authConfig: AuthConfig;
  breakers: CircuitBreakerRegistry;
  startedAt: number;
  /**
   * Clock used by the orchestrator and the rate limiter. Optional so a
   * runtime assembled by a caller does not have to provide one; the real
   * clock is used when it is missing.
   */
  now?: () => Date;
}

export interface RuntimeOverrides {
  store?: SqliteStore;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

/** Builds the runtime (store, orchestrator, auth config) from the environment. */
export function createRuntime(
  env: NodeJS.ProcessEnv = process.env,
  overrides: RuntimeOverrides = {}
): Runtime {
  const now = overrides.now ?? (() => new Date());
  const store =
    overrides.store ??
    new SqliteStore({
      path: env.SQLITE_PATH ?? "/data/sigi.db",
      now: () => Math.floor(now().getTime() / 1000),
    });

  const breakers = new CircuitBreakerRegistry();
  const orchestrator = new Orchestrator({
    store,
    adapters: loadAdapterConfigs(env, overrides.fetchImpl),
    breakers,
    now,
  });

  return {
    store,
    orchestrator,
    authConfig: loadAuthConfig(env),
    breakers,
    startedAt: Date.now(),
    now,
  };
}

let runtime: Runtime | null = null;

export function getRuntime(): Runtime {
  if (!runtime) {
    runtime = createRuntime(process.env);
  }
  return runtime;
}

function errorBody(
  code: ErrorCode,
  message: string,
  retryAfterSeconds?: number
): ErrorResponse {
  return {
    error: {
      code,
      message,
      ...(retryAfterSeconds === undefined
        ? {}
        : { retry_after_seconds: retryAfterSeconds }),
    },
  };
}

/**
 * Maps every failure onto the published `ErrorCode -> HTTP Status` table
 * (SPEC 9.1).
 */
function toErrorResponse(error: unknown): {
  status: ContentfulStatusCode;
  body: ErrorResponse;
  retryAfterSeconds?: number;
} {
  if (error instanceof AuthError) {
    return { status: error.status, body: errorBody(error.code, error.message) };
  }
  if (error instanceof InvalidPayloadError) {
    return {
      status: 400,
      body: errorBody("INVALID_PAYLOAD", error.message),
    };
  }
  if (error instanceof SsrfBlockedError) {
    return {
      status: 403,
      body: errorBody("SSRF_BLOCKED", error.message),
    };
  }
  if (error instanceof MediaTooLargeError) {
    return {
      status: 413,
      body: errorBody("MEDIA_TOO_LARGE", error.message),
    };
  }
  if (error instanceof UnsupportedMediaTypeError) {
    return {
      status: 415,
      body: errorBody("UNSUPPORTED_MEDIA_TYPE", error.message),
    };
  }
  if (error instanceof MediaFetchError) {
    return {
      status: error.status,
      body: errorBody("MEDIA_FETCH_FAILED", error.message),
    };
  }
  if (error instanceof PrivateTeeTextOnlyError) {
    return {
      status: 422,
      body: errorBody("PRIVATE_TEE_TEXT_ONLY", error.message),
    };
  }
  if (error instanceof QuotaExceededError) {
    return {
      status: 429,
      body: errorBody(
        "QUOTA_EXCEEDED",
        error.message,
        error.retryAfterSeconds
      ),
      retryAfterSeconds: error.retryAfterSeconds,
    };
  }
  if (error instanceof GlobalDailyCapError) {
    return {
      status: 429,
      body: errorBody(
        "GLOBAL_DAILY_CAP_REACHED",
        error.message,
        error.retryAfterSeconds
      ),
      retryAfterSeconds: error.retryAfterSeconds,
    };
  }
  if (error instanceof PrivateTeeUnavailableError) {
    return {
      status: 503,
      body: errorBody("PRIVATE_TEE_UNAVAILABLE", error.message, 60),
      retryAfterSeconds: 60,
    };
  }

  // An unexpected internal failure is reported with its own error code so
  // the `ErrorCode -> HTTP Status` contract stays exact (SPEC 9.1).
  return {
    status: 500,
    body: errorBody("INTERNAL_ERROR", "Unexpected internal error"),
  };
}

/**
 * Writes the published error body and mirrors the retry hint of the error
 * into the `Retry-After` header, which the CORS allowlist already exposes.
 */
function jsonError(c: Context, error: unknown) {
  const { status, body, retryAfterSeconds } = toErrorResponse(error);
  if (retryAfterSeconds !== undefined) {
    c.header("Retry-After", String(retryAfterSeconds));
  }
  return c.json(body, status);
}

function remoteAddressOf(c: Context): string | null {
  const env = c.env as
    | { incoming?: { socket?: { remoteAddress?: string | undefined } } }
    | undefined;
  return env?.incoming?.socket?.remoteAddress ?? null;
}

/** The metered subnets a tool call consumes (mirrors the orchestrator). */
function requiredSubnetsForTool(toolName: string | undefined): MeteredSubnetId[] {
  switch (toolName) {
    case "verify_image":
      return ["SN34_BITMIND", "SN22_DESEARCH", "SN64_CHUTES"];
    case "private_verify":
      return ["SN4_TARGON"];
    default:
      return ["SN22_DESEARCH", "SN64_CHUTES"];
  }
}

interface JsonRpcEnvelope {
  method?: string;
  params?: { name?: string };
}

/** Reads the JSON-RPC envelope without consuming the request body. */
async function readJsonRpcEnvelope(
  request: Request
): Promise<JsonRpcEnvelope | null> {
  try {
    const body = await request.clone().json();
    if (typeof body !== "object" || body === null) {
      return null;
    }
    return body as JsonRpcEnvelope;
  } catch {
    return null;
  }
}

/**
 * Rejects an over-quota MCP tool call before any paid subnet call happens,
 * so the client sees the published `429` instead of a JSON-RPC error.
 */
function assertMcpQuota(
  active: Runtime,
  auth: AuthContext,
  toolName: string | undefined
): void {
  const snapshot = active.orchestrator.rateLimiter.peek({
    tier: auth.tier,
    bucketKey: auth.bucketKey,
  });
  const now = Math.floor((active.now?.() ?? new Date()).getTime() / 1000);
  if (snapshot.hourly.used >= snapshot.hourly.limit) {
    throw new QuotaExceededError(
      "hourly",
      Math.max(0, snapshot.hourly.reset_at_unix - now)
    );
  }
  if (snapshot.daily.used >= snapshot.daily.limit) {
    throw new QuotaExceededError(
      "daily",
      Math.max(0, snapshot.daily.reset_at_unix - now)
    );
  }
  active.orchestrator.globalGuard.assertAvailable(
    requiredSubnetsForTool(toolName)
  );
}

export function createApp(getRuntime: () => Runtime): Hono {
  const app = new Hono();

  // Baseline response hardening (CSP, HSTS, nosniff, frame denial). Mounted
  // first so every response carries the headers, including the kill-switch
  // answer and the error bodies.
  app.use("*", securityHeaders());

  // Emergency kill-switch: checked per request, so a runtime env toggle stops
  // upstream subnet spend immediately. `/health` stays exempt for probes.
  app.use("*", maintenanceKillSwitch());

  // Hard input cap at the transport layer (SPEC 3.4): oversized bodies are
  // rejected with 413 MEDIA_TOO_LARGE before they are buffered in full.
  app.use("*", bodySizeGuard());

  app.get("/health", (c) => {
    let active: Runtime;
    try {
      active = getRuntime();
    } catch {
      return c.json(
        {
          status: "down",
          sqlite: "error",
          circuit_breakers: {
            SN34_BITMIND: "closed",
            SN22_DESEARCH: "closed",
            SN23_TRISHOOL: "closed",
            SN4_TARGON: "closed",
            SN64_CHUTES: "closed",
          },
          uptime_seconds: 0,
        },
        503
      );
    }

    const sqliteOk = active.store.ping();
    const circuitBreakers = active.breakers.snapshot();
    const degraded = Object.values(circuitBreakers).some(
      (state) => state !== "closed"
    );

    const body = {
      status: sqliteOk ? (degraded ? "degraded" : "ok") : "down",
      sqlite: sqliteOk ? "ok" : "error",
      circuit_breakers: circuitBreakers,
      uptime_seconds: Math.floor((Date.now() - active.startedAt) / 1000),
    };

    const parsed = HealthResponseSchema.safeParse(body);
    return c.json(parsed.success ? parsed.data : body, sqliteOk ? 200 : 503);
  });

  app.get("/v1/quota", (c) => {
    try {
      const active = getRuntime();
      const auth = authenticateRequest({
        headers: c.req.raw.headers,
        config: active.authConfig,
        remoteAddress: remoteAddressOf(c),
      });

      const snapshot = active.orchestrator.rateLimiter.peek({
        tier: auth.tier,
        bucketKey: auth.bucketKey,
      });
      const global = active.orchestrator.globalGuard.snapshot();

      const body = {
        bucket_key: snapshot.bucket_key,
        hourly: snapshot.hourly,
        daily: snapshot.daily,
        global_subnet_remaining: {
          SN34_BITMIND: global.SN34_BITMIND.remaining,
          SN22_DESEARCH: global.SN22_DESEARCH.remaining,
          // Trishool has no global daily cap, so it is never exhausted.
          SN23_TRISHOOL: null,
          SN4_TARGON: global.SN4_TARGON.remaining,
          SN64_CHUTES: global.SN64_CHUTES.remaining,
        },
      };

      const parsed = QuotaResponseSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          errorBody("INTERNAL_ERROR", "Quota contract violation"),
          500
        );
      }
      return c.json(parsed.data, 200);
    } catch (error) {
      return jsonError(c, error);
    }
  });

  // Auto-Guard (SPEC 3.2.5): the Telegram Bot toggles the per-group opt-in
  // flag and consumes the 15 escalated scans/group/day budget through these
  // routes; the counters live in the `autoguard_groups` SQLite table.
  app.get("/v1/autoguard/groups/:chatId", (c) => {
    try {
      const active = getRuntime();
      const body = handleAutoguardGroupState(c, {
        store: active.store,
        authConfig: active.authConfig,
        remoteAddress: remoteAddressOf(c),
      });
      return c.json(body, 200);
    } catch (error) {
      return jsonError(c, error);
    }
  });

  app.put("/v1/autoguard/groups/:chatId", async (c) => {
    try {
      const active = getRuntime();
      const body = await handleAutoguardGroupUpdate(c, {
        store: active.store,
        authConfig: active.authConfig,
        remoteAddress: remoteAddressOf(c),
      });
      return c.json(body, 200);
    } catch (error) {
      return jsonError(c, error);
    }
  });

  app.post("/v1/autoguard/groups/:chatId/scans", (c) => {
    try {
      const active = getRuntime();
      const body = handleAutoguardScanConsume(c, {
        store: active.store,
        authConfig: active.authConfig,
        remoteAddress: remoteAddressOf(c),
      });
      return c.json(body, 200);
    } catch (error) {
      return jsonError(c, error);
    }
  });

  app.post("/v1/verify", async (c) => {
    try {
      const active = getRuntime();
      const auth = authenticateRequest({
        headers: c.req.raw.headers,
        config: active.authConfig,
        remoteAddress: remoteAddressOf(c),
      });

      const rawBody = await c.req.json().catch(() => null);
      const parsed = VerifyRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        const issues = parsed.error.issues;
        const teeOnly = issues.some(
          (issue) => issue.message === "PRIVATE_TEE_TEXT_ONLY"
        );
        if (teeOnly) {
          return c.json(
            errorBody(
              "PRIVATE_TEE_TEXT_ONLY",
              "Private Mode TEE is only supported for text inputs on Chrome Extension and MCP."
            ),
            422
          );
        }
        const mediaTooLarge = issues.some(
          (issue) =>
            issue.code === "too_big" &&
            issue.path?.includes("media_base64")
        );
        if (mediaTooLarge) {
          return c.json(
            errorBody("MEDIA_TOO_LARGE", "Image payloads are capped at 4 MB"),
            413
          );
        }
        return c.json(
          errorBody(
            "INVALID_PAYLOAD",
            issues[0]?.message ?? "Invalid request payload"
          ),
          400
        );
      }

      const card = await active.orchestrator.verify(parsed.data, auth);
      const validated = VerdictCardSchema.safeParse(card);
      if (!validated.success) {
        return c.json(
          errorBody("INTERNAL_ERROR", "Verdict contract violation"),
          500
        );
      }
      return c.json(validated.data, 200);
    } catch (error) {
      return jsonError(c, error);
    }
  });

  // Remote MCP `Streamable HTTP` (SPEC 8.3 / issue #20). It reuses the same
  // 3-tier `X-API-Key` auth and the same per-IP `public_demo` quota as the
  // REST routes; there is no second auth system and no second container.
  app.post("/mcp", async (c) => {
    try {
      const active = getRuntime();
      const auth = authenticateRequest({
        headers: c.req.raw.headers,
        config: active.authConfig,
        remoteAddress: remoteAddressOf(c),
      });

      const envelope = await readJsonRpcEnvelope(c.req.raw);
      if (envelope?.method === "tools/call") {
        assertMcpQuota(active, auth, envelope.params?.name);
      }

      return await handleMcpRequest(c.req.raw, {
        orchestrator: active.orchestrator,
        auth,
      });
    } catch (error) {
      return jsonError(c, error);
    }
  });

  return app;
}

export const app = createApp(() => getRuntime());

if (process.env.NODE_ENV !== "test") {
  const port = Number(process.env.PORT ?? 8787);
  // The daily caps are validated before the server accepts a single request
  // (issue #87): a cap that cannot be parsed stops the process here instead
  // of leaving the subnet with its default budget for the whole day.
  loadDailyCaps(process.env);
  serve({ fetch: app.fetch, port }, () => {
    console.log(`Sigi Core API listening on http://0.0.0.0:${port}`);
  });
}
