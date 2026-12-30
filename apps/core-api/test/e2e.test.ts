/**
 * Core API end-to-end suite (issue #16).
 *
 * Every request travels the full production path: HTTP -> Hono app ->
 * authentication -> SQLite WAL store -> canonical hash -> cache / singleflight
 * -> the five mock subnet endpoints -> consensus -> schema-validated response.
 *
 * The five Bittensor subnets are simulated by a local HTTP server that
 * replays the offline fixtures in `test/fixtures/*.json`, so the suite never
 * touches the public internet.
 */

import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  HealthResponseSchema,
  QuotaResponseSchema,
  VerdictCardSchema,
} from "@sigi/shared-types";

import { SqliteStore } from "../src/db/sqlite.js";
import {
  Orchestrator,
  SqliteQuotaStore,
  loadAdapterConfigs,
} from "../src/orchestrator.js";
import { createApp, type Runtime } from "../src/server.js";
import { loadAuthConfig } from "../src/security/auth.js";
import { CircuitBreakerRegistry } from "../src/security/circuitBreaker.js";
import {
  GlobalSubnetGuard,
  RateLimiter,
  type MeteredSubnetId,
} from "../src/security/rateLimit.js";

const REQUEST_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_REQUEST_ID = "99999999-2222-4333-8444-555555555555";
const PUBLIC_API_KEY = "public-key";

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

// ---------------------------------------------------------------- mock server

type SubnetName = "bitmind" | "desearch" | "chutes" | "trishool" | "targon";

interface Route {
  subnet: SubnetName;
  path: string;
  fixture: string;
  operation: string;
}

const ROUTES: readonly Route[] = [
  { subnet: "bitmind", path: "/bitmind/detect-image", fixture: "bitmind", operation: "detect_image" },
  { subnet: "desearch", path: "/desearch/search", fixture: "desearch", operation: "search" },
  { subnet: "desearch", path: "/desearch/web/extract", fixture: "desearch", operation: "extract" },
  { subnet: "desearch", path: "/desearch/twitter", fixture: "desearch", operation: "twitter" },
  { subnet: "chutes", path: "/chutes/v1/chat/completions", fixture: "chutes", operation: "chat_completions" },
  { subnet: "trishool", path: "/trishool/v1/chat/completions", fixture: "trishool", operation: "guard" },
  { subnet: "targon", path: "/targon/v1/chat/completions", fixture: "targon", operation: "chat_completions" },
];

interface FixtureFile {
  operations: Record<
    string,
    {
      scenarios: Record<
        string,
        { http_status?: number; headers?: Record<string, string>; body?: unknown }
      >;
    }
  >;
}

const FIXTURES = new Map<string, FixtureFile>();

function fixtureFor(name: string): FixtureFile {
  const cached = FIXTURES.get(name);
  if (cached) return cached;
  const parsed = JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")
  ) as FixtureFile;
  FIXTURES.set(name, parsed);
  return parsed;
}

/** Status used when a subnet is switched into the failure mode. */
const FAILURE_STATUS: Record<SubnetName, number> = {
  bitmind: 500,
  desearch: 500,
  chutes: 504,
  trishool: 500,
  targon: 503,
};

interface MockServer {
  baseUrl: string;
  calls: (subnet: SubnetName) => number;
  failSubnet: (subnet: SubnetName) => void;
  reset: () => void;
  close: () => Promise<void>;
}

async function startMockServer(): Promise<MockServer> {
  const counts = new Map<SubnetName, number>();
  const failing = new Set<SubnetName>();

  const server: Server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    const route = ROUTES.find((candidate) => candidate.path === pathname);
    // Drain the request body before answering so the client never sees a
    // broken pipe.
    req.resume();
    req.on("end", () => {
      if (!route) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: `no mock route for ${pathname}` }));
        return;
      }

      counts.set(route.subnet, (counts.get(route.subnet) ?? 0) + 1);

      if (failing.has(route.subnet)) {
        res.writeHead(FAILURE_STATUS[route.subnet], {
          "content-type": "application/json",
        });
        res.end(JSON.stringify({ detail: `${route.subnet} unavailable` }));
        return;
      }

      const scenario = fixtureFor(route.fixture).operations[route.operation]?.scenarios?.ok;
      const body = scenario?.body;
      const isText = typeof body === "string";
      res.writeHead(scenario?.http_status ?? 200, {
        "content-type": isText
          ? "text/plain; charset=utf-8"
          : "application/json; charset=utf-8",
      });
      res.end(isText ? String(body) : JSON.stringify(body ?? {}));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock server did not bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls: (subnet) => counts.get(subnet) ?? 0,
    failSubnet: (subnet) => {
      failing.add(subnet);
    },
    reset: () => {
      counts.clear();
      failing.clear();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

// ------------------------------------------------------------------ test rig

interface RuntimeOptions {
  hourlyLimit?: number;
  dailyLimit?: number;
  caps?: Partial<Record<MeteredSubnetId, number>>;
}

function buildRuntime(
  store: SqliteStore,
  mock: MockServer,
  options: RuntimeOptions = {}
): Runtime {
  const env = {
    BITMIND_API_KEY: "bitmind-key",
    DESEARCH_API_KEY: "desearch-key",
    CHUTES_API_KEY: "chutes-key",
    CHUTES_MODEL_ID: "chutes-model",
    TRISHOOL_API_KEY: "trishool-key",
    TRISHOOL_MODEL_ID: "trishool-model",
    TARGON_API_KEY: "targon-key",
    TARGON_MODEL_ID: "targon-model",
    BITMIND_BASE_URL: `${mock.baseUrl}/bitmind`,
    DESEARCH_BASE_URL: `${mock.baseUrl}/desearch`,
    CHUTES_BASE_URL: `${mock.baseUrl}/chutes`,
    TRISHOOL_BASE_URL: `${mock.baseUrl}/trishool`,
    TARGON_BASE_URL: `${mock.baseUrl}/targon`,
    INTERNAL_BOT_API_KEY: "internal-key",
    PUBLIC_DEMO_API_KEY: PUBLIC_API_KEY,
  };

  const now = () => new Date();
  const quotaStore = new SqliteQuotaStore(store);
  const breakers = new CircuitBreakerRegistry();
  const orchestrator = new Orchestrator({
    store,
    adapters: loadAdapterConfigs(env),
    breakers,
    rateLimiter: new RateLimiter({
      store: quotaStore,
      limits: {
        public_demo: {
          hourly: options.hourlyLimit ?? 100,
          daily: options.dailyLimit ?? 500,
        },
      },
      now,
    }),
    globalGuard: new GlobalSubnetGuard({
      store: quotaStore,
      caps: options.caps,
      now,
    }),
    now,
  });

  return {
    store,
    orchestrator,
    authConfig: loadAuthConfig(env),
    breakers,
    startedAt: Date.now(),
  };
}

interface VerifyBody {
  request_id?: string;
  surface?: "telegram" | "chrome_extension" | "mcp_server";
  content_type?: "text" | "url" | "image";
  payload: Record<string, unknown>;
  options?: Record<string, unknown>;
}

function verify(
  app: ReturnType<typeof createApp>,
  body: VerifyBody,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.request("/v1/verify", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": PUBLIC_API_KEY,
      ...headers,
    },
    body: JSON.stringify({
      request_id: REQUEST_ID,
      surface: "chrome_extension",
      content_type: "text",
      ...body,
    }),
  });
}

const textBody: VerifyBody = {
  content_type: "text",
  payload: { text: "Transfer 1 BTC to this wallet right now" },
};

const urlBody: VerifyBody = {
  content_type: "url",
  payload: { url: "https://example.com/breaking-claim" },
};

const imageBody: VerifyBody = {
  content_type: "image",
  payload: {
    media_base64: JPEG_BYTES.toString("base64"),
    mime_type: "image/jpeg",
  },
};

describe("Core API end-to-end (HTTP -> SQLite -> Jalur A & B -> quota/SSRF)", () => {
  let mock: MockServer;
  let dir: string;
  let store: SqliteStore;
  let runtime: Runtime;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    mock = await startMockServer();
  });

  afterAll(async () => {
    await mock.close();
  });

  beforeEach(() => {
    mock.reset();
    dir = mkdtempSync(join(tmpdir(), "sigi-e2e-"));
    store = new SqliteStore({
      path: join(dir, "sigi.db"),
      pruneIntervalMs: 60_000,
    });
    runtime = buildRuntime(store, mock);
    app = createApp(() => runtime);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------- Jalur A

  it("verifies a text request and serves the second one from the cache", async () => {
    const first = await verify(app, textBody);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(VerdictCardSchema.safeParse(firstBody).success).toBe(true);
    expect(firstBody.cached).toBe(false);
    expect(firstBody.verdict.status).toBe("SAFE");
    expect(firstBody.signals).toHaveLength(5);

    const startedAt = performance.now();
    const second = await verify(app, textBody);
    const elapsed = performance.now() - startedAt;

    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.cached).toBe(true);
    expect(secondBody.content_hash).toBe(firstBody.content_hash);
    expect(elapsed).toBeLessThan(150);
  });

  it("verifies a url request and serves the second one from the cache", async () => {
    const first = await verify(app, urlBody);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(VerdictCardSchema.safeParse(firstBody).success).toBe(true);
    expect(firstBody.cached).toBe(false);
    expect(firstBody.sources.length).toBeGreaterThan(0);

    const second = await verify(app, urlBody);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.cached).toBe(true);
  });

  it("verifies an image request and serves the second one from the cache", async () => {
    const first = await verify(app, imageBody);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(VerdictCardSchema.safeParse(firstBody).success).toBe(true);
    expect(firstBody.cached).toBe(false);
    expect(mock.calls("bitmind")).toBe(1);

    const second = await verify(app, imageBody);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.cached).toBe(true);
    // The cached answer must not trigger a second upstream forensics call.
    expect(mock.calls("bitmind")).toBe(1);
  });

  it("coalesces 5 concurrent identical image requests into one BitMind call", async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_unused, index) =>
        verify(app, {
          ...imageBody,
          request_id: index === 0 ? REQUEST_ID : OTHER_REQUEST_ID,
        })
      )
    );

    for (const response of responses) {
      expect(response.status).toBe(200);
    }
    const bodies = await Promise.all(responses.map((response) => response.json()));
    for (const body of bodies) {
      expect(VerdictCardSchema.safeParse(body).success).toBe(true);
    }
    expect(bodies.filter((body) => body.cached === false)).toHaveLength(1);
    expect(bodies.filter((body) => body.cached === true)).toHaveLength(4);
    expect(mock.calls("bitmind")).toBe(1);
  });

  it("never answers SAFE when Chutes is unavailable (anti-false-SAFE)", async () => {
    mock.failSubnet("chutes");

    const response = await verify(app, textBody);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.verdict.status).toBe("UNVERIFIED");
    expect(body.verdict.trust_score).toBeNull();
    expect(body.verdict.confidence).toBe(0);
    const desearch = body.signals.find(
      (signal: { subnet: string }) => signal.subnet === "SN22_DESEARCH"
    );
    const chutes = body.signals.find(
      (signal: { subnet: string }) => signal.subnet === "SN64_CHUTES"
    );
    // The evidence subnet answered; only the evaluator failed.
    expect(desearch.status).toBe("ok");
    expect(chutes.status).not.toBe("ok");
  });

  it("keeps the Trishool fallback status visible when the subnet fails", async () => {
    mock.failSubnet("trishool");

    const response = await verify(app, textBody);

    expect(response.status).toBe(200);
    const body = await response.json();
    const trishool = body.signals.find(
      (signal: { subnet: string }) => signal.subnet === "SN23_TRISHOOL"
    );
    expect(trishool.status).toBe("fallback");
    expect(trishool.risk_score).not.toBeNull();
    expect(trishool.cost_usd).toBe(0);
  });

  it("reads the Trishool model name from TRISHOOL_MODEL_ID", () => {
    const adapters = loadAdapterConfigs({ TRISHOOL_MODEL_ID: "trishool-model" });

    expect(adapters.trishool.modelId).toBe("trishool-model");
  });

  // ------------------------------------------------------------- Jalur B

  it("routes Jalur B to Targon only and never touches the cache", async () => {
    const response = await verify(app, {
      ...textBody,
      options: { private_mode_tee: true, language: "id" },
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(VerdictCardSchema.safeParse(body).success).toBe(true);
    expect(body.private_mode_used).toBe(true);
    expect(body.content_hash).toBeNull();
    expect(body.cached).toBe(false);

    expect(mock.calls("targon")).toBe(1);
    expect(mock.calls("bitmind")).toBe(0);
    expect(mock.calls("desearch")).toBe(0);
    expect(mock.calls("chutes")).toBe(0);
    expect(mock.calls("trishool")).toBe(0);

    const publicSignals = body.signals.filter(
      (signal: { subnet: string }) => signal.subnet !== "SN4_TARGON"
    );
    expect(publicSignals).toHaveLength(4);
    for (const signal of publicSignals) {
      expect(signal.status).toBe("skipped");
    }

    const rows = store.db
      .prepare("SELECT COUNT(*) AS count FROM verification_cache")
      .get() as { count: number };
    expect(rows.count).toBe(0);
  });

  it("fails closed with 503 when Targon is unavailable", async () => {
    mock.failSubnet("targon");

    const response = await verify(app, {
      ...textBody,
      options: { private_mode_tee: true, language: "id" },
    });

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error.code).toBe("PRIVATE_TEE_UNAVAILABLE");
  });

  it("rejects private mode TEE from Telegram with 422", async () => {
    const response = await verify(
      app,
      {
        ...textBody,
        surface: "telegram",
        options: { private_mode_tee: true, language: "id" },
      },
      { "x-caller-id": "tg:42" }
    );

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error.code).toBe("PRIVATE_TEE_TEXT_ONLY");
    expect(mock.calls("targon")).toBe(0);
  });

  it("rejects private mode TEE for image content with 422", async () => {
    const response = await verify(app, {
      ...imageBody,
      options: { private_mode_tee: true, language: "id" },
    });

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error.code).toBe("PRIVATE_TEE_TEXT_ONLY");
    expect(mock.calls("targon")).toBe(0);
  });

  // -------------------------------------------------- quota & security guard

  it("keys the public_demo quota by IP and ignores a spoofed X-Caller-Id", async () => {
    const limited = buildRuntime(store, mock, { hourlyLimit: 1 });
    const limitedApp = createApp(() => limited);

    const first = await verify(limitedApp, textBody, { "x-caller-id": "tg:1" });
    expect(first.status).toBe(200);

    const second = await verify(limitedApp, textBody, { "x-caller-id": "tg:2" });
    expect(second.status).toBe(429);
    const body = await second.json();
    expect(body.error.code).toBe("QUOTA_EXCEEDED");
    // The retry hint of the body is mirrored into the `Retry-After` header
    // that the CORS allowlist already exposes.
    expect(Number(second.headers.get("retry-after"))).toBe(
      body.error.retry_after_seconds
    );
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("returns 429 GLOBAL_DAILY_CAP_REACHED when a global cap is exhausted", async () => {
    const capped = buildRuntime(store, mock, { caps: { SN22_DESEARCH: 0 } });
    const cappedApp = createApp(() => capped);

    const response = await verify(cappedApp, textBody);

    expect(response.status).toBe(429);
    const body = await response.json();
    expect(body.error.code).toBe("GLOBAL_DAILY_CAP_REACHED");
    expect(mock.calls("desearch")).toBe(0);
  });

  it("returns 403 SSRF_BLOCKED for a private-network media url", async () => {
    const response = await verify(app, {
      content_type: "image",
      payload: {
        media_url: "http://127.0.0.1:9/secret.jpg",
        mime_type: "image/jpeg",
      },
    });

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error.code).toBe("SSRF_BLOCKED");
    expect(mock.calls("bitmind")).toBe(0);
  });

  it("returns 415 UNSUPPORTED_MEDIA_TYPE for fake magic bytes", async () => {
    const response = await verify(app, {
      content_type: "image",
      payload: {
        media_base64: Buffer.from("this is definitely not an image").toString(
          "base64"
        ),
        mime_type: "image/jpeg",
      },
    });

    expect(response.status).toBe(415);
    const body = await response.json();
    expect(body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(mock.calls("bitmind")).toBe(0);
  });

  it("returns 413 MEDIA_TOO_LARGE for a body above the transport limit", async () => {
    const oversized = "x".repeat(11 * 1024 * 1024);
    const response = await verify(app, {
      content_type: "text",
      payload: { text: oversized },
    });

    expect(response.status).toBe(413);
    const body = await response.json();
    expect(body.error.code).toBe("MEDIA_TOO_LARGE");
  });

  // ------------------------------------------------------- health & quota

  it("returns a schema-valid health response", async () => {
    const response = await app.request("/health");

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(HealthResponseSchema.safeParse(body).success).toBe(true);
    expect(body.sqlite).toBe("ok");
    expect(Object.keys(body.circuit_breakers)).toHaveLength(5);
  });

  it("returns a schema-valid quota response", async () => {
    const response = await app.request("/v1/quota", {
      headers: { "x-api-key": PUBLIC_API_KEY },
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(QuotaResponseSchema.safeParse(body).success).toBe(true);
    expect(body.bucket_key).toBe("public_demo:0.0.0.0");
    expect(body.global_subnet_remaining.SN23_TRISHOOL).toBeNull();
  });
});
