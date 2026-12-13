import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QuotaResponseSchema,
  VerdictCardSchema,
  type SubnetId,
} from "@sigi/shared-types";

import { SqliteStore } from "../src/db/sqlite.js";
import {
  Orchestrator,
  PrivateTeeTextOnlyError,
  type AdapterConfigs,
  type VerifyRequestLike,
} from "../src/orchestrator.js";
import { createApp, createRuntime } from "../src/server.js";
import type { AuthContext } from "../src/security/auth.js";
import { CircuitBreakerRegistry } from "../src/security/circuitBreaker.js";
import {
  GlobalDailyCapError,
  GlobalSubnetGuard,
  QuotaExceededError,
  RateLimiter,
} from "../src/security/rateLimit.js";
import { SqliteQuotaStore } from "../src/orchestrator.js";
import {
  MediaTooLargeError,
  SsrfBlockedError,
  UnsupportedMediaTypeError,
} from "../src/security/ssrf.js";
import { PrivateTeeUnavailableError } from "../src/subnets/targon.js";

const START = 1_700_000_000;
const REQUEST_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_REQUEST_ID = "99999999-2222-4333-8444-555555555555";

function fixture(name: string, operation: string, scenario = "ok"): unknown {
  const parsed = JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")
  ) as {
    operations: Record<
      string,
      { scenarios: Record<string, { http_status?: number; headers?: Record<string, string>; body?: unknown }> }
    >;
  };
  const source = parsed.operations[operation]!.scenarios[scenario]!;
  const body =
    typeof source.body === "string" ? source.body : JSON.stringify(source.body);
  return new Response(body, {
    status: source.http_status ?? 200,
    headers: source.headers,
  });
}

interface FetchMock {
  fetchImpl: typeof fetch;
  calls: (subnet: SubnetId) => number;
  urls: string[];
}

function createFetchMock(options: { targonFails?: boolean } = {}): FetchMock {
  const urls: string[] = [];
  const mock = vi.fn(async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("bitmind")) {
      return fixture("bitmind", "detect_image");
    }
    if (url.includes("desearch")) {
      return url.includes("/web/extract")
        ? fixture("desearch", "extract")
        : fixture("desearch", "search");
    }
    if (url.includes("chutes")) {
      return fixture("chutes", "chat_completions");
    }
    if (url.includes("trishool")) {
      return fixture("trishool", "guard");
    }
    if (url.includes("targon")) {
      if (options.targonFails) {
        return new Response("boom", { status: 500 });
      }
      return fixture("targon", "chat_completions");
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const countFor = (subnet: SubnetId): number => {
    const marker: Record<SubnetId, string> = {
      SN34_BITMIND: "bitmind",
      SN22_DESEARCH: "desearch",
      SN23_TRISHOOL: "trishool",
      SN4_TARGON: "targon",
      SN64_CHUTES: "chutes",
    };
    return urls.filter((url) => url.includes(marker[subnet])).length;
  };

  return {
    fetchImpl: mock as unknown as typeof fetch,
    calls: countFor,
    urls,
  };
}

function adapters(fetchImpl: typeof fetch): AdapterConfigs {
  return {
    bitmind: { apiKey: "k", fetchImpl },
    desearch: { apiKey: "k", fetchImpl },
    chutes: { apiKey: "k", modelId: "m", fetchImpl },
    trishool: { apiKey: "k", fetchImpl },
    targon: { apiKey: "k", modelId: "m", fetchImpl },
  };
}

function authContext(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    tier: "public_demo",
    callerId: "1.2.3.4",
    bucketKey: "public_demo:1.2.3.4",
    keyHash: "hash",
    clientIp: "1.2.3.4",
    ...overrides,
  };
}

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

function textRequest(overrides: Partial<VerifyRequestLike> = {}): VerifyRequestLike {
  return {
    request_id: REQUEST_ID,
    content_type: "text",
    payload: { text: "Transfer 1 BTC to this wallet right now" },
    options: { private_mode_tee: false, language: "id" },
    ...overrides,
  } as VerifyRequestLike;
}

function imageRequest(
  overrides: Partial<VerifyRequestLike> = {},
  requestId = REQUEST_ID
): VerifyRequestLike {
  return {
    request_id: requestId,
    content_type: "image",
    payload: {
      media_base64: JPEG_BYTES.toString("base64"),
      mime_type: "image/jpeg",
    },
    options: { private_mode_tee: false, language: "id" },
    ...overrides,
  } as VerifyRequestLike;
}

describe("Orchestrator (SPEC 3.1 / 3.3)", () => {
  let dir: string;
  let store: SqliteStore;
  let clock: number;
  let net: FetchMock;
  let orchestrator: Orchestrator;

  beforeEach(() => {
    clock = START;
    dir = mkdtempSync(join(tmpdir(), "sigi-orchestrator-"));
    store = new SqliteStore({
      path: join(dir, "sigi.db"),
      now: () => clock,
      pruneIntervalMs: 60_000,
    });
    net = createFetchMock();
    orchestrator = new Orchestrator({
      store,
      adapters: adapters(net.fetchImpl),
      now: () => new Date(clock * 1000),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs Jalur A and returns a schema-valid verdict card", async () => {
    const card = await orchestrator.verify(textRequest(), authContext());

    expect(VerdictCardSchema.safeParse(card).success).toBe(true);
    expect(card.verdict.status).toBe("SAFE");
    expect(card.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(card.cached).toBe(false);
    expect(card.private_mode_used).toBe(false);
    expect(card.signals).toHaveLength(5);
    expect(card.signals.map((signal) => signal.subnet)).toEqual([
      "SN34_BITMIND",
      "SN22_DESEARCH",
      "SN23_TRISHOOL",
      "SN4_TARGON",
      "SN64_CHUTES",
    ]);
    expect(card.signals.find((s) => s.subnet === "SN4_TARGON")?.status).toBe(
      "skipped"
    );
    expect(card.sources.length).toBeGreaterThan(0);
    expect(card.verdict.reasons).toHaveLength(3);
  });

  it("coalesces 5 concurrent identical image requests into 1 BitMind call", async () => {
    const requests = Array.from({ length: 5 }, (_, index) =>
      imageRequest({}, index === 0 ? REQUEST_ID : OTHER_REQUEST_ID)
    );

    const cards = await Promise.all(
      requests.map((request) => orchestrator.verify(request, authContext()))
    );

    expect(net.calls("SN34_BITMIND")).toBe(1);
    expect(net.calls("SN22_DESEARCH")).toBe(1);
    expect(net.calls("SN64_CHUTES")).toBe(1);
    expect(cards.every((card) => VerdictCardSchema.safeParse(card).success)).toBe(
      true
    );
    // The leader is the only one that reports a fresh verdict.
    expect(cards.filter((card) => card.cached === false)).toHaveLength(1);
    expect(cards.filter((card) => card.cached === true)).toHaveLength(4);
  });

  it("serves the second identical request from the SQLite cache", async () => {
    await orchestrator.verify(textRequest(), authContext());
    const bitmindCalls = net.calls("SN34_BITMIND");
    const desearchCalls = net.calls("SN22_DESEARCH");

    const second = await orchestrator.verify(textRequest(), authContext());

    expect(second.cached).toBe(true);
    expect(net.calls("SN34_BITMIND")).toBe(bitmindCalls);
    expect(net.calls("SN22_DESEARCH")).toBe(desearchCalls);
    const cached = store.getCachedVerdict(
      second.content_hash ?? "",
      "id"
    );
    expect(cached).not.toBeNull();
  });

  it("rejects an oversized media_base64 payload", async () => {
    const oversized = Buffer.alloc(5 * 1024 * 1024, 0x41).toString("base64");
    await expect(
      orchestrator.verify(
        imageRequest({
          payload: { media_base64: oversized, mime_type: "image/jpeg" },
        }),
        authContext()
      )
    ).rejects.toBeInstanceOf(MediaTooLargeError);
  });

  it("rejects media whose magic bytes are not a supported image", async () => {
    await expect(
      orchestrator.verify(
        imageRequest({
          payload: {
            media_base64: Buffer.from("not an image").toString("base64"),
            mime_type: "image/jpeg",
          },
        }),
        authContext()
      )
    ).rejects.toBeInstanceOf(UnsupportedMediaTypeError);
  });

  it("blocks private network targets with the SSRF guard", async () => {
    await expect(
      orchestrator.verify(
        imageRequest({
          payload: { media_url: "http://127.0.0.1/secret.jpg" },
        }),
        authContext()
      )
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("enforces the personal hourly quota", async () => {
    const quotaStore = new SqliteQuotaStore(store);
    const rateLimiter = new RateLimiter({
      store: quotaStore,
      limits: { public_demo: { hourly: 1, daily: 30 } },
      now: () => new Date(clock * 1000),
    });
    const limited = new Orchestrator({
      store,
      adapters: adapters(net.fetchImpl),
      rateLimiter,
      now: () => new Date(clock * 1000),
    });

    await limited.verify(textRequest(), authContext());
    await expect(
      limited.verify(textRequest(), authContext())
    ).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it("fails fast when a global subnet cap is exhausted", async () => {
    const quotaStore = new SqliteQuotaStore(store);
    const guard = new GlobalSubnetGuard({
      store: quotaStore,
      caps: { SN22_DESEARCH: 0 },
      now: () => new Date(clock * 1000),
    });
    const capped = new Orchestrator({
      store,
      adapters: adapters(net.fetchImpl),
      globalGuard: guard,
      now: () => new Date(clock * 1000),
    });

    await expect(
      capped.verify(textRequest(), authContext())
    ).rejects.toBeInstanceOf(GlobalDailyCapError);
  });

  it("opens the circuit breaker after repeated subnet failures", async () => {
    const failing = new Orchestrator({
      store,
      adapters: adapters(
        vi.fn(async () => {
          throw new Error("ETIMEDOUT");
        }) as unknown as typeof fetch
      ),
      breakers: new CircuitBreakerRegistry(),
      now: () => new Date(clock * 1000),
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await failing.verify(textRequest(), authContext());
      clock += 1;
    }

    const card = await failing.verify(textRequest(), authContext());
    const desearch = card.signals.find((s) => s.subnet === "SN22_DESEARCH");
    expect(desearch?.status).toBe("circuit_open");
  });

  it("does not decrement global_subnet_usage for an UNVERIFIED response", async () => {
    const failing = new Orchestrator({
      store,
      adapters: adapters(
        vi.fn(async () => {
          throw new Error("ETIMEDOUT");
        }) as unknown as typeof fetch
      ),
      breakers: new CircuitBreakerRegistry(),
      now: () => new Date(clock * 1000),
    });

    const card = await failing.verify(textRequest(), authContext());

    expect(card.verdict.status).toBe("UNVERIFIED");
    // SPEC 9.3: an UNVERIFIED response must not decrement the personal quota
    // nor `global_subnet_usage`.
    expect(store.getGlobalSubnetUsage("SN22_DESEARCH")).toBe(0);
    expect(store.getGlobalSubnetUsage("SN64_CHUTES")).toBe(0);
  });

  it("counts the metered subnet calls of a billable response", async () => {
    const card = await orchestrator.verify(textRequest(), authContext());

    expect(card.verdict.status).not.toBe("UNVERIFIED");
    expect(store.getGlobalSubnetUsage("SN22_DESEARCH")).toBe(1);
    expect(store.getGlobalSubnetUsage("SN64_CHUTES")).toBe(1);
  });

  it("routes Jalur B to Targon only and never writes the cache", async () => {
    const card = await orchestrator.verify(
      textRequest({
        options: { private_mode_tee: true, language: "id" },
      }),
      authContext()
    );

    expect(VerdictCardSchema.safeParse(card).success).toBe(true);
    expect(card.private_mode_used).toBe(true);
    expect(card.content_hash).toBeNull();
    expect(net.calls("SN4_TARGON")).toBe(1);
    expect(net.calls("SN34_BITMIND")).toBe(0);
    expect(net.calls("SN22_DESEARCH")).toBe(0);
    expect(net.calls("SN64_CHUTES")).toBe(0);
    expect(net.calls("SN23_TRISHOOL")).toBe(0);

    const rows = store.db
      .prepare("SELECT COUNT(*) AS count FROM verification_cache")
      .get() as { count: number };
    expect(rows.count).toBe(0);
  });

  it("fails closed when Targon is unavailable", async () => {
    const broken = new Orchestrator({
      store,
      adapters: adapters(createFetchMock({ targonFails: true }).fetchImpl),
      now: () => new Date(clock * 1000),
    });

    await expect(
      broken.verify(
        textRequest({ options: { private_mode_tee: true, language: "id" } }),
        authContext()
      )
    ).rejects.toBeInstanceOf(PrivateTeeUnavailableError);
  });

  it("rejects private mode for non-text content", async () => {
    await expect(
      orchestrator.verify(
        {
          request_id: REQUEST_ID,
          content_type: "url",
          payload: { url: "https://example.com/a" },
          options: { private_mode_tee: true, language: "id" },
        },
        authContext()
      )
    ).rejects.toBeInstanceOf(PrivateTeeTextOnlyError);
  });
});

describe("HTTP routes (SPEC 9.1 / 9.2)", () => {
  let dir: string;
  let store: SqliteStore;
  let net: FetchMock;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    const dirHandle = mkdtempSync(join(tmpdir(), "sigi-routes-"));
    dir = dirHandle;
    store = new SqliteStore({
      path: join(dir, "sigi.db"),
      pruneIntervalMs: 60_000,
    });
    net = createFetchMock();
    const runtime = createRuntime(
      {
        INTERNAL_BOT_API_KEY: "internal-key",
        PUBLIC_DEMO_API_KEY: "public-key",
      },
      { store, fetchImpl: net.fetchImpl }
    );
    app = createApp(() => runtime);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects requests without an API key with 401", async () => {
    const response = await app.request("/v1/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: REQUEST_ID,
        surface: "chrome_extension",
        content_type: "text",
        payload: { text: "hello world" },
      }),
    });

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("returns 422 for private mode from Telegram", async () => {
    const response = await app.request("/v1/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "public-key",
      },
      body: JSON.stringify({
        request_id: REQUEST_ID,
        surface: "telegram",
        content_type: "text",
        payload: { text: "hello world" },
        options: { private_mode_tee: true, language: "id" },
      }),
    });

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error.code).toBe("PRIVATE_TEE_TEXT_ONLY");
  });

  it("returns 400 for a payload that fails schema validation", async () => {
    const response = await app.request("/v1/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "public-key",
      },
      body: JSON.stringify({
        request_id: REQUEST_ID,
        surface: "chrome_extension",
        content_type: "text",
        payload: { text: "x" },
      }),
    });

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("INVALID_PAYLOAD");
  });

  it("verifies a text request and returns a schema-valid card", async () => {
    const response = await app.request("/v1/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "public-key",
      },
      body: JSON.stringify({
        request_id: REQUEST_ID,
        surface: "chrome_extension",
        content_type: "text",
        payload: { text: "Breaking claim about the election" },
        options: { private_mode_tee: false, language: "id" },
      }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(VerdictCardSchema.safeParse(body).success).toBe(true);
  });

  it("returns a schema-valid quota response", async () => {
    const response = await app.request("/v1/quota", {
      headers: { "x-api-key": "public-key" },
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(QuotaResponseSchema.safeParse(body).success).toBe(true);
    // Trishool has no global daily cap, so it reports "no cap" instead of a
    // sentinel number.
    expect(body.global_subnet_remaining.SN23_TRISHOOL).toBeNull();
    expect(body.global_subnet_remaining.SN22_DESEARCH).toBeTypeOf("number");
  });

  it("returns 401 on the quota endpoint without an API key", async () => {
    const response = await app.request("/v1/quota");
    expect(response.status).toBe(401);
  });

  it("returns health with the circuit breaker snapshot", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.sqlite).toBe("ok");
    expect(Object.keys(body.circuit_breakers)).toHaveLength(5);
  });

  it("returns 503 when SQLite is unavailable", async () => {
    store.close();
    const response = await app.request("/health");
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.sqlite).toBe("error");
  });

  it("returns 500 with INTERNAL_ERROR when an unexpected failure occurs", async () => {
    store.close();
    const response = await app.request("/v1/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "public-key",
      },
      body: JSON.stringify({
        request_id: REQUEST_ID,
        surface: "chrome_extension",
        content_type: "text",
        payload: { text: "hello world" },
      }),
    });

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
  });

  it("returns 413 when the request body exceeds the transport limit", async () => {
    const oversized = "x".repeat(6 * 1024 * 1024 + 1024);
    const response = await app.request("/v1/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "public-key",
      },
      body: JSON.stringify({
        request_id: REQUEST_ID,
        surface: "chrome_extension",
        content_type: "text",
        payload: { text: oversized },
      }),
    });

    expect(response.status).toBe(413);
    const body = await response.json();
    expect(body.error.code).toBe("MEDIA_TOO_LARGE");
  });
});
