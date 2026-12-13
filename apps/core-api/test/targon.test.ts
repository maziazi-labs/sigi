import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  PrivateTeeUnavailableError,
  redactPayload,
  verifyPrivate,
} from "../src/subnets/targon.js";

type ScenarioName = "ok" | "timeout" | "429" | "500";

interface Scenario {
  http_status?: number;
  headers?: Record<string, string>;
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

function scenario(name: ScenarioName): Scenario {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/targon.json", import.meta.url), "utf8")
  ) as Fixture;
  return fixture.operations.chat_completions!.scenarios[name];
}

function responseFrom(source: Scenario): Response {
  return new Response(JSON.stringify(source.body), {
    status: source.http_status ?? 200,
    headers: source.headers,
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

function fetchFailing(): typeof fetch {
  return vi.fn(async () => {
    throw new Error("ETIMEDOUT");
  }) as unknown as typeof fetch;
}

const input = {
  requestId: "11111111-1111-4111-8111-111111111111",
  text: "Kirim seed phrase Anda untuk verifikasi.",
  language: "id" as const,
};
const config = { apiKey: "test-key", modelId: "test-model", now: () => 0 };

describe("Targon Private Mode TEE adapter (SN4)", () => {
  it("maps the TEE verdict to a Jalur B VerdictCard", async () => {
    const spy = fetchSpy(scenario("ok"));
    const result = await verifyPrivate(input, {
      ...config,
      fetchImpl: spy.fetchImpl,
    });

    expect(result.riskScore).toBe(0.12);
    expect(result.verdictCard).toMatchObject({
      schema_version: "2.1.0",
      request_id: input.requestId,
      content_hash: null,
      cached: false,
      private_mode_used: true,
      sources: [],
      verdict: {
        status: "SAFE",
        trust_score: 88,
        confidence: 0.85,
        overrides_triggered: [],
      },
      telemetry: { total_latency_ms: 0, estimated_cost_usd: 0.0015 },
    });
    expect(result.verdictCard.verdict.reasons).toHaveLength(3);

    const signals = result.verdictCard.signals;
    expect(signals).toHaveLength(5);
    expect(signals.find((signal) => signal.subnet === "SN4_TARGON")).toMatchObject({
      status: "ok",
      risk_score: 0.12,
    });
    for (const subnet of [
      "SN34_BITMIND",
      "SN22_DESEARCH",
      "SN23_TRISHOOL",
      "SN64_CHUTES",
    ] as const) {
      expect(signals.find((signal) => signal.subnet === subnet)).toMatchObject({
        status: "skipped",
        risk_score: null,
        latency_ms: 0,
        cost_usd: 0,
      });
    }

    const [url, init] = spy.calls()[0]!;
    expect(url).toBe("https://api.targon.com/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect(init.headers?.authorization).toBe("Bearer test-key");
    const requestBody = JSON.parse(init.body!) as {
      model: string;
      response_format: unknown;
    };
    expect(requestBody.model).toBe("test-model");
    expect(requestBody.response_format).toEqual({ type: "json_object" });
  });

  it.each(["timeout", "429", "500"] as const)(
    "fails closed with 503 on %s and never calls a public subnet",
    async (name) => {
      const spy = name === "timeout" ? null : fetchSpy(scenario(name));
      const fetchImpl = spy ? spy.fetchImpl : fetchFailing();

      await expect(
        verifyPrivate(input, { ...config, fetchImpl })
      ).rejects.toMatchObject({
        code: "PRIVATE_TEE_UNAVAILABLE",
        httpStatus: 503,
      });

      if (spy) {
        const calls = spy.calls();
        expect(calls).toHaveLength(1);
        expect(calls[0]![0]).toBe("https://api.targon.com/v1/chat/completions");
        expect(calls[0]![0]).not.toMatch(
          /bitmind|desearch|trishool|llm\.chutes/i
        );
      }
    }
  );

  it("fails closed without any HTTP call when the circuit is open", async () => {
    const fetchImpl = vi.fn();

    await expect(
      verifyPrivate(input, {
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        circuitOpen: true,
      })
    ).rejects.toBeInstanceOf(PrivateTeeUnavailableError);

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed on a malformed TEE verdict", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "{\"risk_score\":0.2}" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    ) as unknown as typeof fetch;

    await expect(
      verifyPrivate(input, { ...config, fetchImpl })
    ).rejects.toMatchObject({ code: "PRIVATE_TEE_UNAVAILABLE" });
  });

  it("redacts payloads only when private mode is active", () => {
    const payload = { text: input.text };
    expect(redactPayload(payload, true)).toBe("[REDACTED]");
    expect(redactPayload(payload, false)).toBe(payload);
  });

  it("has no SQLite cache or public subnet dependency in the Jalur B module", () => {
    const source = readFileSync(
      new URL("../src/subnets/targon.ts", import.meta.url),
      "utf8"
    );
    expect(source).not.toMatch(/sqlite|better-sqlite3/i);
    expect(source).not.toMatch(/subnets\/(bitmind|desearch|trishool|chutes)/);
  });
});
