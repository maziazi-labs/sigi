/**
 * Regression suite for issue #88: a failing media fetch must answer with the
 * typed `MEDIA_FETCH_FAILED` error and never with the generic
 * `500 INTERNAL_ERROR`.
 *
 * The upstream of the media fetch is replaced by a deterministic stand-in, so
 * the suite never touches the public internet. The real fetch (403, 404 and
 * timeout) is covered by the SSRF suite in `security.test.ts`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorResponseSchema } from "@sigi/shared-types";

const upstream = vi.hoisted(() => ({
  message: "Upstream returned HTTP 403",
}));

vi.mock("../src/security/ssrf.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/security/ssrf.js")>();
  return {
    ...actual,
    fetchImageSafely: vi.fn(async () => {
      throw new actual.MediaFetchError(upstream.message);
    }),
  };
});

import { SqliteStore } from "../src/db/sqlite.js";
import {
  Orchestrator,
  loadAdapterConfigs,
} from "../src/orchestrator.js";
import { createApp, type Runtime } from "../src/server.js";
import { loadAuthConfig } from "../src/security/auth.js";
import { CircuitBreakerRegistry } from "../src/security/circuitBreaker.js";

const PUBLIC_API_KEY = "public-key";

const ENV = {
  BITMIND_API_KEY: "bitmind-key",
  DESEARCH_API_KEY: "desearch-key",
  CHUTES_API_KEY: "chutes-key",
  CHUTES_MODEL_ID: "chutes-model",
  TRISHOOL_API_KEY: "trishool-key",
  TARGON_API_KEY: "targon-key",
  TARGON_MODEL_ID: "targon-model",
  INTERNAL_BOT_API_KEY: "internal-key",
  PUBLIC_DEMO_API_KEY: PUBLIC_API_KEY,
};

const IMAGE_BODY = {
  request_id: "11111111-2222-4333-8444-555555555555",
  surface: "chrome_extension",
  content_type: "image",
  payload: {
    media_url: "https://upload.wikimedia.org/example/photo.jpg",
    mime_type: "image/jpeg",
  },
};

describe("a failing media fetch answers with a typed error (issue #88)", () => {
  let dir: string;
  let store: SqliteStore;
  let runtime: Runtime;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sigi-media-error-"));
    store = new SqliteStore({ path: join(dir, "sigi.db") });
    const now = () => new Date();
    runtime = {
      store,
      orchestrator: new Orchestrator({
        store,
        adapters: loadAdapterConfigs(ENV),
        breakers: new CircuitBreakerRegistry(),
        now,
      }),
      authConfig: loadAuthConfig(ENV),
      breakers: new CircuitBreakerRegistry(),
      startedAt: Date.now(),
      now,
    };
    app = createApp(() => runtime);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function verifyImage(): Promise<Response> {
    return app.request("/v1/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": PUBLIC_API_KEY,
      },
      body: JSON.stringify(IMAGE_BODY),
    });
  }

  it("answers 422 MEDIA_FETCH_FAILED when the upstream refuses the fetch", async () => {
    upstream.message = "Upstream returned HTTP 403";

    const response = await verifyImage();
    const body = await response.json();

    expect(response.status).toBe(422);
    expect(response.status).not.toBe(500);
    expect(body.error.code).toBe("MEDIA_FETCH_FAILED");
    expect(body.error.code).not.toBe("INTERNAL_ERROR");
    expect(body.error.message).toBe("Upstream returned HTTP 403");
    expect(ErrorResponseSchema.safeParse(body).success).toBe(true);
  });

  it("answers 422 MEDIA_FETCH_FAILED when the upstream has no such media", async () => {
    upstream.message = "Upstream returned HTTP 404";

    const response = await verifyImage();
    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("MEDIA_FETCH_FAILED");
    expect(ErrorResponseSchema.safeParse(body).success).toBe(true);
  });

  it("answers 422 MEDIA_FETCH_FAILED when the upstream times out", async () => {
    upstream.message = "Media fetch failed: Headers Timeout Error";

    const response = await verifyImage();
    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("MEDIA_FETCH_FAILED");
    expect(body.error.message).toBe("Media fetch failed: Headers Timeout Error");
    expect(ErrorResponseSchema.safeParse(body).success).toBe(true);
  });
});
