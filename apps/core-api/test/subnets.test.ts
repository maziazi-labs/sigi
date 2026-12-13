import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { detectImage } from "../src/subnets/bitmind.js";
import { evaluateEvidence } from "../src/subnets/chutes.js";
import { fetchEvidence } from "../src/subnets/desearch.js";
import { guardText } from "../src/subnets/trishool.js";

type ScenarioName = "ok" | "timeout" | "429" | "500";

interface Scenario {
  latency_ms: number;
  http_status?: number;
  headers?: Record<string, string>;
  error?: string;
  body?: unknown;
}

interface Fixture {
  operations: Record<string, { scenarios: Record<ScenarioName, Scenario> }>;
}

interface CapturedInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

function load(name: string): Fixture {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")
  ) as Fixture;
}

function scenario(
  fixture: string,
  operation: string,
  name: ScenarioName
): Scenario {
  return load(fixture).operations[operation]!.scenarios[name];
}

function responseFrom(source: Scenario): Response {
  const headers = new Headers(source.headers);
  const body =
    typeof source.body === "string" ? source.body : JSON.stringify(source.body);
  return new Response(body, {
    status: source.http_status ?? 200,
    headers,
  });
}

function fetchSpy(source: Scenario): {
  fetchImpl: typeof fetch;
  calls: () => Array<[string, CapturedInit]>;
} {
  const mock = vi.fn(async (..._args: unknown[]) => responseFrom(source));
  return {
    fetchImpl: mock as unknown as typeof fetch,
    calls: () => mock.mock.calls as unknown as Array<[string, CapturedInit]>,
  };
}

function fetchReturning(source: Scenario): typeof fetch {
  return fetchSpy(source).fetchImpl;
}

function fetchFailing(): typeof fetch {
  return vi.fn(async () => {
    throw new Error("ETIMEDOUT");
  }) as unknown as typeof fetch;
}

const config = { apiKey: "test-key", now: () => 0 };

describe("BitMind adapter (SN34)", () => {
  const operation = "detect_image";

  it("maps ok confidence to r_SN34 and records cost", async () => {
    const spy = fetchSpy(scenario("bitmind", operation, "ok"));
    const result = await detectImage("https://example.com/a.jpg", {
      ...config,
      fetchImpl: spy.fetchImpl,
    });

    expect(result.syntheticProbability).toBe(0.12);
    expect(result.signal).toMatchObject({
      subnet: "SN34_BITMIND",
      status: "ok",
      risk_score: 0.12,
      cost_usd: 0.002,
    });

    const [url, init] = spy.calls()[0]!;
    expect(url).toBe("https://api.bitmind.ai/detect-image");
    expect(init.method).toBe("POST");
    expect(init.headers?.authorization).toBe("Bearer test-key");
    expect(JSON.parse(init.body!)).toEqual({ image: "https://example.com/a.jpg" });
  });

  it.each(["timeout", "429", "500"] as const)(
    "fails closed on %s",
    async (name) => {
      const fetchImpl =
        name === "timeout"
          ? fetchFailing()
          : fetchReturning(scenario("bitmind", operation, name));
      const result = await detectImage("https://example.com/a.jpg", {
        ...config,
        fetchImpl,
      });

      expect(result.syntheticProbability).toBeNull();
      expect(result.signal).toMatchObject({
        subnet: "SN34_BITMIND",
        status: "timeout",
        risk_score: null,
        cost_usd: 0,
      });
    }
  );
});

describe("Desearch adapter (SN22)", () => {
  it("maps web search results to VerdictCard sources", async () => {
    const spy = fetchSpy(scenario("desearch", "search", "ok"));
    const result = await fetchEvidence(
      { kind: "text", query: "bittensor subnet 34" },
      { ...config, fetchImpl: spy.fetchImpl }
    );

    expect(result.signal).toMatchObject({
      subnet: "SN22_DESEARCH",
      status: "ok",
      risk_score: null,
      cost_usd: 0.001,
    });
    expect(result.sources[0]).toMatchObject({
      title: "BitMind subnet 34 image detection",
      url: "https://example.com/bittensor-subnet-34-bitmind",
      platform: "web",
      published_at: "2026-11-18T00:00:00.000Z",
    });

    const [url, init] = spy.calls()[0]!;
    expect(url).toBe("https://api.desearch.ai/search");
    expect(init.method).toBe("POST");
    expect(init.headers?.authorization).toBe("test-key");
    expect(JSON.parse(init.body!)).toEqual({
      query: "bittensor subnet 34",
      count: 5,
      highlights: true,
    });
  });

  it("maps X posts with the x platform", async () => {
    const spy = fetchSpy(scenario("desearch", "twitter", "ok"));
    const result = await fetchEvidence(
      { kind: "x", query: "bittensor" },
      { ...config, fetchImpl: spy.fetchImpl }
    );

    expect(result.sources[0]).toMatchObject({
      platform: "x",
      url: "https://x.com/example/status/1866000000000000001",
      published_at: "2026-12-12T09:15:00.000Z",
    });
    expect(result.sources[0]?.snippet).toContain("BitMind SN34");

    const [url, init] = spy.calls()[0]!;
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/twitter");
    expect(parsed.searchParams.get("count")).toBe("5");
    expect(parsed.searchParams.get("sort")).toBe("Top");
    expect(init.method).toBe("GET");
  });

  it("maps extracted page text", async () => {
    const spy = fetchSpy(scenario("desearch", "extract", "ok"));
    const result = await fetchEvidence(
      { kind: "url", url: "https://example.com/article" },
      { ...config, fetchImpl: spy.fetchImpl }
    );

    expect(result.sources[0]).toMatchObject({
      title: "Extracted page",
      url: "https://example.com/article",
      platform: "web",
    });
    expect(result.sources[0]?.snippet).toContain("Artificial intelligence");

    const [url, init] = spy.calls()[0]!;
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/web/extract");
    expect(parsed.searchParams.get("url")).toBe("https://example.com/article");
    expect(parsed.searchParams.get("format")).toBe("text");
    expect(init.method).toBe("GET");
  });

  it.each(["timeout", "429", "500"] as const)(
    "returns no sources on search %s",
    async (name) => {
      const fetchImpl =
        name === "timeout"
          ? fetchFailing()
          : fetchReturning(scenario("desearch", "search", name));
      const result = await fetchEvidence(
        { kind: "text", query: "bittensor" },
        { ...config, fetchImpl }
      );

      expect(result.sources).toEqual([]);
      expect(result.signal).toMatchObject({
        subnet: "SN22_DESEARCH",
        status: "timeout",
        risk_score: null,
        cost_usd: 0,
      });
    }
  );

  it.each([
    ["twitter", { kind: "x" as const, query: "bittensor" }],
    ["extract", { kind: "url" as const, url: "https://example.com/article" }],
  ])("returns no sources when %s fails", async (operation, input) => {
    for (const name of ["timeout", "429", "500"] as const) {
      const fetchImpl =
        name === "timeout"
          ? fetchFailing()
          : fetchReturning(scenario("desearch", operation, name));
      const result = await fetchEvidence(input, { ...config, fetchImpl });

      expect(result.sources, `${operation}/${name}`).toEqual([]);
      expect(result.signal.status, `${operation}/${name}`).toBe("timeout");
    }
  });

  it("drops non-http source URLs", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              { url: "javascript:alert(1)", title: "bad" },
              { url: "https://example.com/ok", title: "good" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    ) as unknown as typeof fetch;

    const result = await fetchEvidence(
      { kind: "text", query: "x" },
      { ...config, fetchImpl }
    );

    expect(result.sources.map((source) => source.url)).toEqual([
      "https://example.com/ok",
    ]);
  });
});

describe("Trishool adapter (SN23)", () => {
  it("maps ok guard score to r_SN23", async () => {
    const spy = fetchSpy(scenario("trishool", "guard", "ok"));
    const result = await guardText("hello there", {
      ...config,
      fetchImpl: spy.fetchImpl,
    });

    expect(result.signal).toMatchObject({
      subnet: "SN23_TRISHOOL",
      status: "ok",
      risk_score: 0.08,
      cost_usd: 0.0005,
    });

    const [url, init] = spy.calls()[0]!;
    expect(url).toBe("https://api.trishool.ai/v1/guard");
    expect(init.method).toBe("POST");
    expect(init.headers?.authorization).toBe("Bearer test-key");
    expect(JSON.parse(init.body!)).toEqual({ text: "hello there" });
  });

  it("falls back to local scam rules on timeout", async () => {
    const result = await guardText("please share your seed phrase", {
      ...config,
      fetchImpl: fetchFailing(),
    });

    expect(result.signal).toMatchObject({
      subnet: "SN23_TRISHOOL",
      status: "fallback",
      risk_score: 0.9,
      cost_usd: 0,
    });
    expect(result.signal.summary).toContain("SEED_PHRASE");
  });

  it.each(["429", "500"] as const)("falls back on %s", async (name) => {
    const result = await guardText("hello there", {
      ...config,
      fetchImpl: fetchReturning(scenario("trishool", "guard", name)),
    });

    expect(result.signal).toMatchObject({
      subnet: "SN23_TRISHOOL",
      status: "fallback",
      risk_score: 0.1,
      cost_usd: 0,
    });
  });
});

describe("Chutes adapter (SN64)", () => {
  const operation = "chat_completions";
  const input = { evidence: "raw evidence snippet", language: "id" as const };
  const chutesConfig = { ...config, modelId: "test-model" };

  it("parses the structured verdict and counts token cost", async () => {
    const spy = fetchSpy(scenario("chutes", operation, "ok"));
    const result = await evaluateEvidence(input, {
      ...chutesConfig,
      fetchImpl: spy.fetchImpl,
    });

    expect(result.signal).toMatchObject({
      subnet: "SN64_CHUTES",
      status: "ok",
      risk_score: null,
    });
    expect(result.evidenceRisk).toBe(0.18);
    expect(result.reasons).toHaveLength(3);
    expect(result.signal.cost_usd).toBeCloseTo(0.000304, 6);

    const [url, init] = spy.calls()[0]!;
    expect(url).toBe("https://llm.chutes.ai/v1/chat/completions");
    expect(init.method).toBe("POST");
    const requestBody = JSON.parse(init.body!) as {
      model: string;
      response_format: unknown;
    };
    expect(requestBody.model).toBe("test-model");
    expect(requestBody.response_format).toEqual({ type: "json_object" });
  });

  it.each(["timeout", "429", "500"] as const)(
    "uses the deterministic fallback on %s",
    async (name) => {
      const fetchImpl =
        name === "timeout"
          ? fetchFailing()
          : fetchReturning(scenario("chutes", operation, name));
      const result = await evaluateEvidence(input, {
        ...chutesConfig,
        fetchImpl,
      });

      expect(result.evidenceRisk).toBeNull();
      expect(result.headline.length).toBeGreaterThan(0);
      expect(result.reasons).toHaveLength(3);
      expect(result.signal).toMatchObject({
        subnet: "SN64_CHUTES",
        status: "fallback",
        risk_score: null,
        cost_usd: 0,
      });
    }
  );

  it("never emits a negative cost for malformed usage", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    evidence_risk: 0.2,
                    headline: "h",
                    reasons: ["a", "b", "c"],
                  }),
                },
              },
            ],
            usage: { total_tokens: -5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    ) as unknown as typeof fetch;

    const result = await evaluateEvidence(input, {
      ...chutesConfig,
      fetchImpl,
    });

    expect(result.signal.cost_usd).toBe(0);
  });

  it("skips the HTTP call when less than 2s remain", async () => {
    const fetchImpl = vi.fn();
    const result = await evaluateEvidence(input, {
      ...chutesConfig,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      remainingMs: 1_500,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.signal.status).toBe("fallback");
  });
});
