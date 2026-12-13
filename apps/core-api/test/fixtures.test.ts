import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type ScenarioName = "ok" | "timeout" | "429" | "500";

interface Scenario {
  latency_ms: number;
  http_status?: number;
  headers?: Record<string, string>;
  error?: string;
  body?: unknown;
}

interface Operation {
  method: "GET" | "POST";
  path: string;
  scenarios: Record<ScenarioName, Scenario>;
}

interface Fixture {
  subnet: string;
  mode: "standard" | "private_tee";
  base_url: string;
  auth: { header: string; scheme: "Bearer" | "raw" };
  operations: Record<string, Operation>;
  meta: { source: string; verified_at: string; notes?: string };
}

const EXPECTED = {
  SN34_BITMIND: {
    file: "bitmind.json",
    mode: "standard",
    operations: ["detect_image"],
  },
  SN22_DESEARCH: {
    file: "desearch.json",
    mode: "standard",
    operations: ["search", "twitter", "extract"],
  },
  SN23_TRISHOOL: {
    file: "trishool.json",
    mode: "standard",
    operations: ["guard"],
  },
  SN4_TARGON: {
    file: "targon.json",
    mode: "private_tee",
    operations: ["chat_completions"],
  },
  SN64_CHUTES: {
    file: "chutes.json",
    mode: "standard",
    operations: ["chat_completions"],
  },
} as const satisfies Record<
  string,
  { file: string; mode: Fixture["mode"]; operations: readonly string[] }
>;

function readFixture(file: string): { raw: string; fixture: Fixture } {
  const raw = readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8");
  return { raw, fixture: JSON.parse(raw) as Fixture };
}

describe.each(Object.entries(EXPECTED))("%s fixture", (subnet, expected) => {
  const { raw, fixture } = readFixture(expected.file);

  it("parses and identifies the subnet and mode", () => {
    expect(fixture.subnet).toBe(subnet);
    expect(fixture.mode).toBe(expected.mode);
    expect(new URL(fixture.base_url).protocol).toBe("https:");
  });

  it("declares auth and operation metadata", () => {
    expect(fixture.auth.header).toBe("Authorization");
    expect(["Bearer", "raw"]).toContain(fixture.auth.scheme);
    expect(Object.keys(fixture.operations).sort()).toEqual(
      [...expected.operations].sort()
    );

    for (const operation of Object.values(fixture.operations)) {
      expect(["GET", "POST"]).toContain(operation.method);
      expect(operation.path.startsWith("/")).toBe(true);
    }
  });

  it.each(["ok", "timeout", "429", "500"] as const)(
    "covers the %s scenario for every operation",
    (name) => {
      for (const [operationName, operation] of Object.entries(
        fixture.operations
      )) {
        const scenario = operation.scenarios[name];
        expect(scenario, `${operationName}.${name} missing`).toBeDefined();
        expect(scenario.latency_ms).toBeTypeOf("number");
        expect(scenario.latency_ms).toBeGreaterThanOrEqual(0);

        if (name === "timeout") {
          expect(scenario.error).toBe("ETIMEDOUT");
          expect(scenario.http_status).toBeUndefined();
          expect(scenario.body).toBeUndefined();
          continue;
        }

        expect(scenario.error).toBeUndefined();
        expect(scenario.http_status).toBe(name === "ok" ? 200 : Number(name));
        expect(scenario.headers?.["content-type"]).toBeDefined();
        expect(scenario.body).toBeDefined();
      }
    }
  );

  it("sets retry-after on every 429 response", () => {
    for (const operation of Object.values(fixture.operations)) {
      expect(operation.scenarios["429"].headers?.["retry-after"]).toMatch(
        /^\d+$/
      );
    }
  });

  it("records a verified source and no credentials", () => {
    expect(fixture.meta.source).toMatch(/^https:\/\//);
    expect(fixture.meta.verified_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(raw.toLowerCase()).not.toMatch(
      /(sk-[a-z0-9]{16,}|gh[opu]_[a-z0-9]{16,}|bearer\s+[a-z0-9._-]{20,})/
    );
  });
});
