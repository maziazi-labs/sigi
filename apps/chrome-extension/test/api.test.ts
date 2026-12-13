import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const VERDICT_CARD = {
  schema_version: "2.1.0",
  request_id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  content_hash: null,
  cached: false,
  private_mode_used: true,
  verdict: {
    status: "UNVERIFIED",
    trust_score: null,
    confidence: 0,
    overrides_triggered: [],
    headline: "TEE verdict unavailable",
    reasons: ["Single-signal TEE path"],
  },
  sources: [],
  signals: [
    {
      subnet: "SN34_BITMIND",
      status: "skipped",
      risk_score: null,
      latency_ms: 0,
      cost_usd: 0,
      summary: "skipped",
    },
    {
      subnet: "SN22_DESEARCH",
      status: "skipped",
      risk_score: null,
      latency_ms: 0,
      cost_usd: 0,
      summary: "skipped",
    },
    {
      subnet: "SN23_TRISHOOL",
      status: "skipped",
      risk_score: null,
      latency_ms: 0,
      cost_usd: 0,
      summary: "skipped",
    },
    {
      subnet: "SN4_TARGON",
      status: "ok",
      risk_score: 0.1,
      latency_ms: 120,
      cost_usd: 0.001,
      summary: "tee ok",
    },
    {
      subnet: "SN64_CHUTES",
      status: "skipped",
      risk_score: null,
      latency_ms: 0,
      cost_usd: 0,
      summary: "skipped",
    },
  ],
  telemetry: { total_latency_ms: 120, estimated_cost_usd: 0.001 },
};

const storageWrites: { area: string; items: Record<string, unknown> }[] = [];

function installChromeMock(): void {
  storageWrites.length = 0;
  const session = {
    get: async () => ({}),
    set: async (items: Record<string, unknown>) => {
      storageWrites.push({ area: "session", items });
    },
    remove: async () => undefined,
  };
  const local = {
    get: async () => ({}),
    set: async (items: Record<string, unknown>) => {
      storageWrites.push({ area: "local", items });
    },
    remove: async () => undefined,
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: { session, local },
  };
}

describe("verify() in Mode Privat TEE", () => {
  beforeEach(() => {
    installChromeMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("marks the request as private and writes nothing to storage", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => VERDICT_CARD,
    }));
    vi.stubGlobal("fetch", fetchMock);

    const { verify } = await import("../src/lib/api.js");
    const card = await verify(
      { type: "text", text: "a sensitive transcript" },
      { privateModeTee: true }
    );

    expect(card.private_mode_used).toBe(true);

    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body
    );
    expect(body.options.private_mode_tee).toBe(true);
    expect(body.content_type).toBe("text");

    // The TEE payload and verdict must never be persisted anywhere.
    expect(storageWrites).toEqual([]);
  });

  it("surfaces a 503 PRIVATE_TEE_UNAVAILABLE as a fail-closed error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 503,
        json: async () => ({
          error: {
            code: "PRIVATE_TEE_UNAVAILABLE",
            message: "Targon SN4 is unreachable.",
            retry_after_seconds: 60,
          },
        }),
      }))
    );

    const { SigiApiError, verify } = await import("../src/lib/api.js");

    await expect(
      verify(
        { type: "text", text: "a sensitive transcript" },
        { privateModeTee: true }
      )
    ).rejects.toMatchObject({
      code: "PRIVATE_TEE_UNAVAILABLE",
      status: 503,
      retryAfterSeconds: 60,
    });

    expect(SigiApiError).toBeDefined();
  });

  it("refuses non-text content in private mode before any request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { verify } = await import("../src/lib/api.js");

    await expect(
      verify(
        { type: "url", url: "https://example.com/a" },
        { privateModeTee: true }
      )
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(storageWrites).toEqual([]);
  });
});
