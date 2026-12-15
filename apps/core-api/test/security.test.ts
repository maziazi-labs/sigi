import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import {
  AuthError,
  authenticateRequest,
  extractClientIp,
  hashApiKey,
  timingSafeKeyEquals,
  type AuthConfig,
} from "../src/security/auth.js";
import {
  ALL_SUBNETS,
  CircuitBreakerRegistry,
} from "../src/security/circuitBreaker.js";
import {
  BODY_SIZE_LIMITS,
  DEFAULT_SECURITY_HEADERS,
  bodySizeGuard,
  corsAllowlist,
  filterSafeSourceUrls,
  isSafeSourceUrl,
  maintenanceKillSwitch,
  redactForLog,
  redactHeadersForLog,
  resolveCorsOrigins,
  securityHeaders,
} from "../src/security/headers.js";
import {
  DEFAULT_DAILY_CAPS,
  GlobalDailyCapError,
  GlobalSubnetGuard,
  InMemoryQuotaStore,
  QuotaExceededError,
  RateLimiter,
  loadDailyCaps,
  utcDateKey,
  type MeteredSubnetId,
} from "../src/security/rateLimit.js";
import {
  FETCH_TIMEOUT_MS,
  MAX_MEDIA_BYTES,
  MAX_REDIRECTS,
  MediaFetchError,
  MediaTooLargeError,
  SsrfBlockedError,
  UnsupportedMediaTypeError,
  assertHttpUrl,
  assertImageMagicBytes,
  assertPublicIp,
  assertSafeFetchUrl,
  createValidatingLookup,
  detectImageMime,
  fetchImageSafely,
  isBlockedIp,
  type HostResolver,
} from "../src/security/ssrf.js";
import { createApp } from "../src/server.js";

const AUTH_CONFIG: AuthConfig = {
  internalBotApiKey: "internal-secret-key",
  publicDemoApiKey: "public-demo-key",
  judgeByokApiKeys: ["judge-secret-key"],
  trustedProxyHops: 0,
};

function makeClock(startIso = "2026-12-13T10:15:00.000Z") {
  let current = new Date(startIso);
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
  };
}

type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

async function startServer(handler: RequestHandler) {
  const server = createServer(handler);
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test server did not bind a TCP port");
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function testResolver(allowedHost: string): HostResolver {
  return async (hostname) => {
    if (hostname === allowedHost) {
      return [{ address: "127.0.0.1", family: 4 }];
    }
    throw new SsrfBlockedError(`Blocked redirect target: ${hostname}`);
  };
}

describe("auth (3-tier, timing-safe, anti-spoofing)", () => {
  it("compares API keys in constant time", () => {
    expect(timingSafeKeyEquals("correct-horse", "correct-horse")).toBe(true);
    expect(timingSafeKeyEquals("correct-horse", "correct-horsf")).toBe(false);
    expect(timingSafeKeyEquals("short", "a-much-longer-key-value")).toBe(false);
  });

  it("public_demo ignores a spoofed X-Caller-Id and keys the bucket by client IP", () => {
    const context = authenticateRequest({
      config: AUTH_CONFIG,
      remoteAddress: "203.0.113.10",
      headers: {
        "x-api-key": "public-demo-key",
        "x-caller-id": "tg:999999",
        "x-forwarded-for": "1.1.1.1",
      },
    });
    expect(context.tier).toBe("public_demo");
    expect(context.callerId).toBe("203.0.113.10");
    expect(context.bucketKey).toBe("public_demo:203.0.113.10");
  });

  it("internal_bot trusts X-Caller-Id and requires it to be present", () => {
    const context = authenticateRequest({
      config: AUTH_CONFIG,
      headers: {
        "x-api-key": "internal-secret-key",
        "x-caller-id": "tg:4242",
      },
    });
    expect(context.tier).toBe("internal_bot");
    expect(context.callerId).toBe("tg:4242");
    expect(context.bucketKey).toBe("internal_bot:tg:4242");

    expect(() =>
      authenticateRequest({
        config: AUTH_CONFIG,
        headers: { "x-api-key": "internal-secret-key" },
      })
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_PAYLOAD", status: 400 })
    );
    expect(() =>
      authenticateRequest({
        config: AUTH_CONFIG,
        headers: {
          "x-api-key": "internal-secret-key",
          "x-caller-id": "not-a-telegram-id",
        },
      })
    ).toThrow(AuthError);
  });

  it("binds judge keys to their identity and BYOK keys to the client IP", () => {
    const judge = authenticateRequest({
      config: AUTH_CONFIG,
      remoteAddress: "203.0.113.10",
      headers: { "x-api-key": "judge-secret-key" },
    });
    expect(judge.tier).toBe("judge_or_byok");
    expect(judge.callerId).toBe("judge");
    expect(judge.bucketKey).toBe(`judge:${hashApiKey("judge-secret-key")}`);

    // The BYOK key is the caller's own upstream key. It is metered by client
    // IP, not by key hash, so rotating it cannot mint a new bucket.
    const byok = authenticateRequest({
      config: AUTH_CONFIG,
      remoteAddress: "203.0.113.10",
      headers: { "x-api-key": "my-own-upstream-key" },
    });
    expect(byok.tier).toBe("judge_or_byok");
    expect(byok.callerId).toBe("byok");
    expect(byok.bucketKey).toBe("byok:203.0.113.10");
  });

  it("keeps one BYOK bucket per client IP, so rotating the key cannot mint a new one", () => {
    const bucketFor = (apiKey: string) =>
      authenticateRequest({
        config: AUTH_CONFIG,
        remoteAddress: "203.0.113.10",
        headers: { "x-api-key": apiKey },
      }).bucketKey;

    const first = bucketFor("random-key-1");
    const second = bucketFor("random-key-2");
    const third = bucketFor("random-key-3");

    expect(first).toBe("byok:203.0.113.10");
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(new Set([first, second, third]).size).toBe(1);
  });

  it("gives different client IPs different BYOK buckets, proxy hop included", () => {
    const proxyConfig: AuthConfig = { ...AUTH_CONFIG, trustedProxyHops: 1 };

    const first = authenticateRequest({
      config: proxyConfig,
      remoteAddress: "10.0.0.5",
      headers: {
        "x-api-key": "random-key-1",
        "x-forwarded-for": "198.51.100.9",
      },
    });
    const second = authenticateRequest({
      config: proxyConfig,
      remoteAddress: "10.0.0.5",
      headers: {
        "x-api-key": "random-key-2",
        "x-forwarded-for": "198.51.100.10",
      },
    });
    // Same client IP behind the trusted proxy, different key: same bucket.
    const sameIp = authenticateRequest({
      config: proxyConfig,
      remoteAddress: "10.0.0.5",
      headers: {
        "x-api-key": "random-key-3",
        "x-forwarded-for": "198.51.100.9",
      },
    });

    expect(first.bucketKey).toBe("byok:198.51.100.9");
    expect(second.bucketKey).toBe("byok:198.51.100.10");
    expect(first.bucketKey).not.toBe(second.bucketKey);
    expect(sameIp.bucketKey).toBe(first.bucketKey);
  });

  it("rejects missing and invalid keys", () => {
    expect(() =>
      authenticateRequest({ config: AUTH_CONFIG, headers: {} })
    ).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED", status: 401 }));

    expect(() =>
      authenticateRequest({
        config: { ...AUTH_CONFIG, judgeByokApiKeys: [] },
        headers: { "x-api-key": "   " },
      })
    ).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED" }));
  });

  it("only trusts X-Forwarded-For when trusted proxy hops are configured", () => {
    expect(
      extractClientIp({
        headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.9" },
        remoteAddress: "10.0.0.5",
        trustedProxyHops: 0,
      })
    ).toBe("10.0.0.5");

    expect(
      extractClientIp({
        headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.9" },
        remoteAddress: "10.0.0.5",
        trustedProxyHops: 1,
      })
    ).toBe("198.51.100.9");

    expect(
      extractClientIp({
        headers: { "x-real-ip": "198.51.100.20" },
        remoteAddress: "10.0.0.5",
        trustedProxyHops: 1,
      })
    ).toBe("198.51.100.20");
  });

  it("canonicalizes IPv4-mapped IPv6 so bucket keys cannot be bypassed", () => {
    expect(
      extractClientIp({
        headers: {},
        remoteAddress: "::ffff:203.0.113.10",
        trustedProxyHops: 0,
      })
    ).toBe("203.0.113.10");
  });
});

describe("HTTP headers, CORS, body limits, kill-switch, log redaction", () => {
  function buildApp() {
    const app = new Hono();
    app.use("*", securityHeaders());
    app.use(
      "*",
      corsAllowlist({
        allowedOrigins: [
          "chrome-extension://abcdefghijklmnop",
          "https://web.sigi.example",
        ],
      })
    );
    app.use("*", bodySizeGuard());
    app.get("/health", (c) => c.text("ok"));
    app.get("/x", (c) => c.text("ok"));
    app.post("/v1/verify", (c) => c.text("ok"));
    app.post("/mcp", (c) => c.text("ok"));
    return app;
  }

  it("sets strict security headers", async () => {
    const response = await buildApp().request("/x");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'"
    );
    expect(response.headers.get("strict-transport-security")).toContain(
      "max-age=31536000"
    );
  });

  it("allows only explicit CORS origins and never wildcards", async () => {
    expect(() =>
      corsAllowlist({ allowedOrigins: ["*"] })
    ).toThrowError(/Invalid CORS origin/);

    const allowed = await buildApp().request("/v1/verify", {
      method: "OPTIONS",
      headers: {
        origin: "chrome-extension://abcdefghijklmnop",
        "access-control-request-method": "POST",
        "access-control-request-headers": "x-api-key,content-type",
      },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(
      "chrome-extension://abcdefghijklmnop"
    );
    expect(allowed.headers.get("access-control-allow-headers")).toContain(
      "X-API-Key"
    );

    const denied = await buildApp().request("/v1/verify", {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
      },
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("parses CORS allowlist env without inventing a wildcard", () => {
    expect(
      resolveCorsOrigins({
        CORS_ALLOWED_ORIGINS: "https://a.example, https://b.example",
        CHROME_EXTENSION_ORIGIN: "chrome-extension://abcdefghijklmnop",
      })
    ).toEqual([
      "https://a.example",
      "https://b.example",
      "chrome-extension://abcdefghijklmnop",
    ]);
    expect(resolveCorsOrigins({})).toEqual([]);
  });

  it("caps /mcp at 64 KB and /v1/verify at 6 MB", async () => {
    expect(BODY_SIZE_LIMITS["/mcp"]).toBe(64 * 1024);
    expect(BODY_SIZE_LIMITS["/v1/verify"]).toBe(6 * 1024 * 1024);

    const response = await buildApp().request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(64 * 1024 + 1),
    });
    expect(response.status).toBe(413);
    const payload = (await response.json()) as {
      error: { code: string };
    };
    expect(payload.error.code).toBe("MEDIA_TOO_LARGE");
  });

  it("maintenance kill-switch reacts to runtime env toggles and exempts /health", async () => {
    const env: NodeJS.ProcessEnv = {};
    const app = new Hono();
    app.use("*", maintenanceKillSwitch(env));
    app.get("/health", (c) => c.text("ok"));
    let upstreamCalls = 0;
    app.post("/v1/verify", (c) => {
      upstreamCalls += 1;
      return c.text("ran");
    });

    expect((await app.request("/v1/verify", { method: "POST" })).status).toBe(200);
    expect(upstreamCalls).toBe(1);

    // Same middleware instance: flipping the env must take effect immediately.
    env.SIGI_MAINTENANCE_MODE = "true";
    const blocked = await app.request("/v1/verify", { method: "POST" });
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect(await blocked.json()).toMatchObject({
      error: { code: "MAINTENANCE_MODE" },
    });
    expect(upstreamCalls).toBe(1);

    expect((await app.request("/health")).status).toBe(200);

    env.SIGI_MAINTENANCE_MODE = "false";
    expect((await app.request("/v1/verify", { method: "POST" })).status).toBe(200);
    expect(upstreamCalls).toBe(2);
  });

  it("mounts the kill-switch in the real app before any runtime work", async () => {
    process.env.SIGI_MAINTENANCE_MODE = "true";
    try {
      const app = createApp(() => {
        throw new Error("runtime must not be touched during maintenance");
      });

      const blocked = await app.request("/v1/verify", { method: "POST" });
      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toMatchObject({
        error: { code: "MAINTENANCE_MODE" },
      });

      // /health is exempt: it reaches its handler instead of the kill-switch.
      const health = await app.request("/health");
      const body = (await health.json()) as { status?: string };
      expect(body.status).toBe("down");
    } finally {
      delete process.env.SIGI_MAINTENANCE_MODE;
    }
  });

  it("serves the default security headers on every response of the real app", async () => {
    const app = createApp(() => {
      throw new Error("runtime must not be touched for this assertion");
    });

    // The error route of the runtime (`/health` answers 503) and the unknown
    // route (404) are asserted together: the headers are set after the
    // handler, so they have to survive both a handled error and the default
    // Hono answer.
    for (const path of ["/health", "/not-a-route"]) {
      const response = await app.request(path);

      expect(response.status).toBe(path === "/health" ? 503 : 404);
      for (const [name, value] of Object.entries(DEFAULT_SECURITY_HEADERS)) {
        expect(response.headers.get(name)).toBe(value);
      }
    }
  });

  it("redacts API keys, bearer tokens, and private-mode payloads", () => {
    const redacted = redactForLog(
      {
        headers: {
          "X-API-Key": "super-secret-key",
          Authorization: "Bearer abc.def.ghi",
        },
        body: {
          options: { private_mode_tee: true },
          payload: { text: "my sensitive private claim" },
          media_base64: "AAAA",
        },
        nested: { api_key: "another-secret" },
      },
      { secrets: ["super-secret-key", "another-secret"] }
    );
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("super-secret-key");
    expect(serialized).not.toContain("abc.def.ghi");
    expect(serialized).not.toContain("my sensitive private claim");
    expect(serialized).not.toContain("another-secret");
    expect(serialized).not.toContain("AAAA");
    expect(serialized).toContain("[REDACTED]");

    const headers = redactHeadersForLog({
      "X-API-Key": "hidden",
      "Content-Type": "application/json",
    });
    expect(headers["X-API-Key"]).toBe("[REDACTED]");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("blocks javascript:/data: verdict source URLs", () => {
    expect(isSafeSourceUrl("https://example.com/article")).toBe(true);
    expect(isSafeSourceUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeSourceUrl("data:text/html,<script>alert(1)</script>")).toBe(
      false
    );
    expect(
      filterSafeSourceUrls([
        { title: "ok", url: "https://example.com" },
        { title: "bad", url: "javascript:alert(1)" },
      ])
    ).toEqual([{ title: "ok", url: "https://example.com" }]);
  });
});

describe("SSRF egress guard", () => {
  const blocked = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
  ];

  it("blocks every private, loopback, link-local and bogon range", () => {
    for (const ip of blocked) {
      expect(isBlockedIp(ip), ip).toBe(true);
      expect(() => assertPublicIp(ip), ip).toThrow(SsrfBlockedError);
    }
    expect(isBlockedIp("1.1.1.1")).toBe(false);
    expect(isBlockedIp("8.8.8.8")).toBe(false);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
    expect(() => assertPublicIp("1.1.1.1")).not.toThrow();
  });

  it("rejects non-http(s) schemes and literal private hosts before connecting", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "ftp://example.com/file",
      "file:///etc/passwd",
    ]) {
      expect(() => assertHttpUrl(url), url).toThrow(SsrfBlockedError);
    }

    for (const url of [
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://100.64.0.1/",
    ]) {
      expect(() => assertSafeFetchUrl(url), url).toThrow(SsrfBlockedError);
    }

    expect(assertSafeFetchUrl("https://example.com/image.png").hostname).toBe(
      "example.com"
    );
  });

  it("validates DNS answers before any socket is opened", async () => {
    const validating = createValidatingLookup(async () => [
      { address: "127.0.0.1", family: 4 },
    ]);
    await expect(validating("rebind.example")).rejects.toBeInstanceOf(
      SsrfBlockedError
    );

    const publicResolver = createValidatingLookup(async () => [
      { address: "1.1.1.1", family: 4 },
    ]);
    await expect(publicResolver("public.example")).resolves.toEqual([
      { address: "1.1.1.1", family: 4 },
    ]);
  });

  it("verifies magic bytes instead of trusting the declared MIME type", () => {
    expect(MAX_MEDIA_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_REDIRECTS).toBe(3);
    expect(FETCH_TIMEOUT_MS).toBe(5_000);

    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const webp = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);

    expect(detectImageMime(png)).toBe("image/png");
    expect(detectImageMime(jpeg)).toBe("image/jpeg");
    expect(detectImageMime(webp)).toBe("image/webp");
    expect(detectImageMime(Buffer.from("not an image"))).toBeNull();

    expect(() =>
      assertImageMagicBytes(Buffer.from("not an image"), "image/png")
    ).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_MEDIA_TYPE", status: 415 })
    );
  });
});

describe("SSRF streaming fetch integration", () => {
  it("follows max 3 redirects and re-validates every hop", async () => {
    const server = await startServer((req, res) => {
      if (req.url === "/redirect-evil") {
        res.writeHead(302, { location: "http://evil.test/private" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const url = `http://ok.test:${server.port}/redirect-evil`;
      await expect(
        fetchImageSafely(url, { resolver: testResolver("ok.test") })
      ).rejects.toBeInstanceOf(SsrfBlockedError);
    } finally {
      await server.close();
    }
  });

  it("stops after three redirect hops", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(302, { location: "/loop" });
      res.end();
    });

    try {
      const url = `http://ok.test:${server.port}/loop`;
      await expect(
        fetchImageSafely(url, { resolver: testResolver("ok.test") })
      ).rejects.toThrowError(/redirect limit/);
    } finally {
      await server.close();
    }
  });

  it("rejects a body whose bytes are not a valid image", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "image/png" });
      res.end("definitely not a png");
    });

    try {
      const url = `http://ok.test:${server.port}/fake.png`;
      await expect(
        fetchImageSafely(url, { resolver: testResolver("ok.test") })
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeError);
    } finally {
      await server.close();
    }
  });

  it("returns magic-byte verified images", async () => {
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(png);
    });

    try {
      const url = `http://ok.test:${server.port}/image`;
      const result = await fetchImageSafely(url, {
        resolver: testResolver("ok.test"),
      });
      expect(result.mimeType).toBe("image/png");
      expect(result.bytes.equals(png)).toBe(true);
      expect(result.redirects).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("maps an upstream refusal onto the typed MEDIA_FETCH_FAILED error", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(403);
      res.end();
    });

    try {
      const url = `http://ok.test:${server.port}/refused.jpg`;
      await expect(
        fetchImageSafely(url, { resolver: testResolver("ok.test") })
      ).rejects.toThrowError(
        expect.objectContaining({ code: "MEDIA_FETCH_FAILED", status: 422 })
      );
      await expect(
        fetchImageSafely(url, { resolver: testResolver("ok.test") })
      ).rejects.toBeInstanceOf(MediaFetchError);
    } finally {
      await server.close();
    }
  });

  it("maps a missing upstream media onto the typed MEDIA_FETCH_FAILED error", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    try {
      const url = `http://ok.test:${server.port}/missing.jpg`;
      await expect(
        fetchImageSafely(url, { resolver: testResolver("ok.test") })
      ).rejects.toThrowError(
        expect.objectContaining({ code: "MEDIA_FETCH_FAILED", status: 422 })
      );
    } finally {
      await server.close();
    }
  });

  it("maps a timed out upstream onto the typed MEDIA_FETCH_FAILED error", async () => {
    const server = await startServer(() => {
      // The upstream never answers, so the header timeout of the fetch fires.
    });

    try {
      const url = `http://ok.test:${server.port}/slow.jpg`;
      await expect(
        fetchImageSafely(url, {
          resolver: testResolver("ok.test"),
          timeoutMs: 250,
        })
      ).rejects.toThrowError(
        expect.objectContaining({ code: "MEDIA_FETCH_FAILED", status: 422 })
      );
    } finally {
      await server.close();
    }
  });

  it("aborts a streaming download once it crosses 10 MB", async () => {
    const server = await startServer((_req, res) => {
      res.on("error", () => undefined);
      res.writeHead(200, { "content-type": "image/jpeg" });
      const chunk = Buffer.alloc(256 * 1024);
      chunk[0] = 0xff;
      chunk[1] = 0xd8;
      chunk[2] = 0xff;
      for (let index = 0; index < 41; index += 1) {
        res.write(chunk);
      }
      res.end(Buffer.from([0x00]));
    });

    try {
      const url = `http://ok.test:${server.port}/huge.jpg`;
      await expect(
        fetchImageSafely(url, { resolver: testResolver("ok.test") })
      ).rejects.toBeInstanceOf(MediaTooLargeError);
    } finally {
      await server.close();
    }
  }, 20_000);
});

describe("personal rate limits", () => {
  it("enforces 10/hour and 30/day for public_demo buckets", () => {
    const clock = makeClock("2026-12-13T10:15:00.000Z");
    const store = new InMemoryQuotaStore();
    const limiter = new RateLimiter({ store, now: clock.now });
    const bucket = {
      tier: "public_demo" as const,
      bucketKey: "public_demo:203.0.113.10",
    };

    for (let index = 0; index < 10; index += 1) {
      expect(limiter.consume(bucket).hourly.used).toBe(index + 1);
    }

    let hourlyError: QuotaExceededError | null = null;
    try {
      limiter.consume(bucket);
    } catch (error) {
      hourlyError = error as QuotaExceededError;
    }
    expect(hourlyError).toBeInstanceOf(QuotaExceededError);
    expect(hourlyError?.scope).toBe("hourly");
    expect(hourlyError?.retryAfterSeconds).toBeGreaterThan(0);
    expect(hourlyError?.retryAfterSeconds).toBeLessThanOrEqual(3_600);

    // Next hour: the hourly window resets.
    clock.advance(3_600_000);
    for (let index = 0; index < 10; index += 1) {
      expect(limiter.consume(bucket).daily.used).toBe(11 + index);
    }
  });

  it("enforces 30/day even when the hourly window resets", () => {
    const clock = makeClock();
    const store = new InMemoryQuotaStore();
    const limiter = new RateLimiter({
      store,
      now: clock.now,
      limits: { public_demo: { hourly: 100, daily: 30 } },
    });
    const bucket = {
      tier: "public_demo" as const,
      bucketKey: "public_demo:203.0.113.10",
    };

    for (let index = 0; index < 30; index += 1) {
      limiter.consume(bucket);
    }
    let dailyError: QuotaExceededError | null = null;
    try {
      limiter.consume(bucket);
    } catch (error) {
      dailyError = error as QuotaExceededError;
    }
    expect(dailyError).toBeInstanceOf(QuotaExceededError);
    expect(dailyError?.scope).toBe("daily");
    expect(dailyError?.retryAfterSeconds).toBeGreaterThan(0);
    expect(dailyError?.retryAfterSeconds).toBeLessThanOrEqual(86_400);
  });

  it("enforces 60/hour and 300/day for judge_or_byok", () => {
    const clock = makeClock();
    const store = new InMemoryQuotaStore();
    const limiter = new RateLimiter({ store, now: clock.now });
    const bucket = {
      tier: "judge_or_byok" as const,
      bucketKey: "byok:203.0.113.10",
    };

    for (let index = 0; index < 60; index += 1) {
      limiter.consume(bucket);
    }
    expect(() => limiter.consume(bucket)).toThrowError(
      expect.objectContaining({ code: "QUOTA_EXCEEDED", scope: "hourly" })
    );
  });

  it("cannot exceed the judge_or_byok limit by rotating BYOK keys from one IP", () => {
    const clock = makeClock();
    const store = new InMemoryQuotaStore();
    const limiter = new RateLimiter({ store, now: clock.now });
    const keys = ["rotated-key-1", "rotated-key-2", "rotated-key-3"];

    // Every rotated key from the same client IP resolves to the same bucket,
    // so the tier limit is spent by the first key.
    for (let index = 0; index < 60; index += 1) {
      const auth = authenticateRequest({
        config: AUTH_CONFIG,
        remoteAddress: "203.0.113.10",
        headers: { "x-api-key": keys[index % keys.length] },
      });
      limiter.consume({ tier: auth.tier, bucketKey: auth.bucketKey });
    }

    const rotated = authenticateRequest({
      config: AUTH_CONFIG,
      remoteAddress: "203.0.113.10",
      headers: { "x-api-key": "rotated-key-4" },
    });
    expect(() =>
      limiter.consume({ tier: rotated.tier, bucketKey: rotated.bucketKey })
    ).toThrowError(
      expect.objectContaining({ code: "QUOTA_EXCEEDED", scope: "hourly" })
    );
  });

  it("isolates buckets by IP and by key hash", () => {
    const clock = makeClock();
    const store = new InMemoryQuotaStore();
    const limiter = new RateLimiter({ store, now: clock.now });

    for (let index = 0; index < 10; index += 1) {
      limiter.consume({
        tier: "public_demo",
        bucketKey: "public_demo:203.0.113.10",
      });
    }
    expect(() =>
      limiter.consume({
        tier: "public_demo",
        bucketKey: "public_demo:203.0.113.11",
      })
    ).not.toThrow();
  });

  it("peek never increments the counters", () => {
    const clock = makeClock();
    const store = new InMemoryQuotaStore();
    const limiter = new RateLimiter({ store, now: clock.now });
    const bucket = { tier: "public_demo", bucketKey: "public_demo:1.2.3.4" };

    limiter.consume(bucket);
    const snapshot = limiter.peek(bucket);
    expect(snapshot.hourly.used).toBe(1);
    expect(limiter.peek(bucket).hourly.used).toBe(1);
  });
});

describe("global daily subnet caps", () => {
  it("uses the SPEC default caps and env overrides", () => {
    expect(DEFAULT_DAILY_CAPS).toEqual({
      SN34_BITMIND: 25,
      SN22_DESEARCH: 200,
      SN64_CHUTES: 300,
      SN4_TARGON: 50,
    });
    expect(loadDailyCaps({ BITMIND_DAILY_CAP: "7" })).toEqual({
      SN34_BITMIND: 7,
      SN22_DESEARCH: 200,
      SN64_CHUTES: 300,
      SN4_TARGON: 50,
    });
  });

  it("fails fast with 429 GLOBAL_DAILY_CAP_REACHED for exhausted subnets only", () => {
    const clock = makeClock("2026-12-13T09:00:00.000Z");
    const store = new InMemoryQuotaStore();
    const guard = new GlobalSubnetGuard({ store, now: clock.now });
    const day = utcDateKey(clock.now());

    for (let index = 0; index < DEFAULT_DAILY_CAPS.SN34_BITMIND; index += 1) {
      store.incrementSubnetUsage("SN34_BITMIND", day);
    }

    let capError: GlobalDailyCapError | null = null;
    try {
      guard.assertAvailable(["SN34_BITMIND"]);
    } catch (error) {
      capError = error as GlobalDailyCapError;
    }
    expect(capError).toBeInstanceOf(GlobalDailyCapError);
    expect(capError?.status).toBe(429);
    expect(capError?.code).toBe("GLOBAL_DAILY_CAP_REACHED");
    expect(capError?.subnets).toEqual(["SN34_BITMIND"]);
    expect(capError?.retryAfterSeconds).toBeGreaterThan(0);
    expect(capError?.retryAfterSeconds).toBeLessThanOrEqual(86_400);

    expect(() => guard.assertAvailable(["SN22_DESEARCH"])).not.toThrow();

    guard.recordCalls(["SN22_DESEARCH", "SN22_DESEARCH"]);
    expect(store.getSubnetUsage("SN22_DESEARCH", day)).toBe(1);
  });
});

describe("per-subnet circuit breaker", () => {
  it("opens after 3 consecutive 5xx and half-opens after 60s", () => {
    let nowMs = 1_000_000;
    const breaker = new CircuitBreakerRegistry({ now: () => nowMs });

    breaker.recordHttpStatus("SN34_BITMIND", 500);
    breaker.recordHttpStatus("SN34_BITMIND", 500);
    expect(breaker.getState("SN34_BITMIND")).toBe("closed");

    breaker.recordHttpStatus("SN34_BITMIND", 503);
    expect(breaker.getState("SN34_BITMIND")).toBe("open");
    expect(breaker.acquire("SN34_BITMIND")).toBe(false);

    nowMs += 59_999;
    expect(breaker.acquire("SN34_BITMIND")).toBe(false);

    nowMs += 1;
    expect(breaker.acquire("SN34_BITMIND")).toBe(true);
    expect(breaker.getState("SN34_BITMIND")).toBe("half_open");
    expect(breaker.acquire("SN34_BITMIND")).toBe(false);

    breaker.recordSuccess("SN34_BITMIND");
    expect(breaker.getState("SN34_BITMIND")).toBe("closed");
    expect(breaker.acquire("SN34_BITMIND")).toBe(true);
  });

  it("opens immediately on a single HTTP 429", () => {
    const breaker = new CircuitBreakerRegistry();
    breaker.recordHttpStatus("SN64_CHUTES", 429);
    expect(breaker.getState("SN64_CHUTES")).toBe("open");
    expect(breaker.acquire("SN64_CHUTES")).toBe(false);
  });

  it("reopens when the half-open probe fails", () => {
    let nowMs = 0;
    const breaker = new CircuitBreakerRegistry({ now: () => nowMs });

    breaker.recordHttpStatus("SN4_TARGON", 429);
    nowMs += 60_000;
    expect(breaker.acquire("SN4_TARGON")).toBe(true);
    breaker.recordTimeout("SN4_TARGON");
    expect(breaker.getState("SN4_TARGON")).toBe("open");
    expect(breaker.acquire("SN4_TARGON")).toBe(false);

    nowMs += 60_000;
    expect(breaker.acquire("SN4_TARGON")).toBe(true);
  });

  it("resets the consecutive failure count after a success", () => {
    const breaker = new CircuitBreakerRegistry();
    breaker.recordHttpStatus("SN22_DESEARCH", 500);
    breaker.recordHttpStatus("SN22_DESEARCH", 500);
    breaker.recordHttpStatus("SN22_DESEARCH", 200);
    breaker.recordHttpStatus("SN22_DESEARCH", 500);
    breaker.recordHttpStatus("SN22_DESEARCH", 500);
    expect(breaker.getState("SN22_DESEARCH")).toBe("closed");
    breaker.recordHttpStatus("SN22_DESEARCH", 500);
    expect(breaker.getState("SN22_DESEARCH")).toBe("open");
  });

  it("reports all five subnets in the health snapshot", () => {
    const snapshot = new CircuitBreakerRegistry().snapshot();
    expect(Object.keys(snapshot).sort()).toEqual([...ALL_SUBNETS].sort());
    expect(Object.values(snapshot).every((state) => state === "closed")).toBe(
      true
    );
  });
});
