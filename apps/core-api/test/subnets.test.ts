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

function fetchReturning(source: Scenario): typeof fetch {
  return vi.fn(async () => responseFrom(source)) as unknown as typeof fetch;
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
    const result = await detectImage("https://example.com/a.jpg", {
      ...config,
      fetchImpl: fetchReturning(scenario("bitmind", operation, "ok")),
    });

    expect(result.syntheticProbability).toBe(0.12);
    expect(result.signal).toMatchObject({
      subnet: "SN34_BITMIND",
      status: "ok",
      risk_score: 0.12,
      cost_usd: 0.002,
    });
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
    const result = await fetchEvidence(
      { kind: "text", query: "bittensor subnet 34" },
      { ...config, fetchImpl: fetchReturning(scenario("desearch", "search", "ok")) }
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
  });

  it("maps X posts with the x platform", async () => {
    const result = await fetchEvidence(
      { kind: "x", query: "bittensor" },
      { ...config, fetchImpl: fetchReturning(scenario("desearch", "twitter", "ok")) }
    );

    expect(result.sources[0]).toMatchObject({
      platform: "x",
      url: "https://x.com/example/status/1866000000000000001",
      published_at: "2026-12-12T09:15:00.000Z",
    });
    expect(result.sources[0]?.snippet).toContain("BitMind SN34");
  });

  it("maps extracted page text", async () => {
    const result = await fetchEvidence(
      { kind: "url", url: "https://example.com/article" },
      { ...config, fetchImpl: fetchReturning(scenario("desearch", "extract", "ok")) }
    );

    expect(result.sources[0]).toMatchObject({
      title: "Extracted page",
      url: "https://example.com/article",
      platform: "web",
    });
    expect(result.sources[0]?.snippet).toContain("Artificial intelligence");
  });

  it.each(["timeout", "429", "500"] as const)(
    "returns no sources on %s",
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
});

describe("Trishool adapter (SN23)", () => {
  it("maps ok guard score to r_SN23", async () => {
    const result = await guardText("hello there", {
      ...config,
      fetchImpl: fetchReturning(scenario("trishool", "guard", "ok")),
    });

    expect(result.signal).toMatchObject({
      subnet: "SN23_TRISHOOL",
      status: "ok",
      risk_score: 0.08,
      cost_usd: 0.0005,
    });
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
    const result = await evaluateEvidence(input, {
      ...chutesConfig,
      fetchImpl: fetchReturning(scenario("chutes", operation, "ok")),
    });

    expect(result.signal).toMatchObject({
      subnet: "SN64_CHUTES",
      status: "ok",
      risk_score: null,
    });
    expect(result.evidenceRisk).toBe(0.18);
    expect(result.reasons).toHaveLength(3);
    expect(result.signal.cost_usd).toBeCloseTo(0.000304, 6);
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
