import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  costPerThousand,
  DEFAULT_UNIT_PRICE_USD,
  percentile,
  STUB_RISK_SCORES,
  STUB_TOKEN_COUNT,
} from "../lib/stats.js";

const REPORT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "RESULTS.md",
);

/** Cost of one Chutes verdict synthesis, priced per 1,000 tokens. */
function chutesCostUsd(tokens: number = STUB_TOKEN_COUNT): number {
  return (tokens / 1000) * DEFAULT_UNIT_PRICE_USD.SN64_CHUTES;
}

/** The subnets the runner measured the text and URL suite calling. */
const TEXT_SUBNET_COST_USD =
  DEFAULT_UNIT_PRICE_USD.SN22_DESEARCH +
  DEFAULT_UNIT_PRICE_USD.SN23_TRISHOOL +
  chutesCostUsd();

/** The subnets the runner measured the image suite calling. */
const IMAGE_SUBNET_COST_USD =
  DEFAULT_UNIT_PRICE_USD.SN34_BITMIND +
  DEFAULT_UNIT_PRICE_USD.SN22_DESEARCH +
  DEFAULT_UNIT_PRICE_USD.SN23_TRISHOOL +
  chutesCostUsd();

/** The subnet the runner measured the Mode Privat TEE suite calling. */
const TEE_SUBNET_COST_USD = DEFAULT_UNIT_PRICE_USD.SN4_TARGON;

const TEXT_SAMPLES = 50;
const IMAGE_SAMPLES = 15;
const CACHE_REPLAYS = 15;

describe("percentile", () => {
  it("uses the nearest-rank method", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.5)).toBe(7);
    expect(percentile([7], 0.95)).toBe(7);

    const twenty = Array.from({ length: 20 }, (_unused, index) => index + 1);
    expect(percentile(twenty, 0.5)).toBe(10);
    expect(percentile(twenty, 0.95)).toBe(19);
  });

  it("falls on the largest observation with fewer than twenty samples", () => {
    const nineteen = Array.from({ length: 19 }, (_unused, index) => index + 1);
    expect(percentile(nineteen, 0.95)).toBe(19);

    const fifteen = Array.from({ length: 15 }, (_unused, index) => index + 1);
    expect(percentile(fifteen, 0.95)).toBe(15);
  });
});

describe("cost per 1,000 calls", () => {
  it("projects the published cost of the text and URL suite", () => {
    const charged = TEXT_SUBNET_COST_USD * TEXT_SAMPLES;
    expect(charged).toBeCloseTo(0.091, 6);
    expect(costPerThousand(charged, TEXT_SAMPLES)).toBeCloseTo(1.82, 6);
  });

  it("projects the published cost of the image suite", () => {
    const charged = IMAGE_SUBNET_COST_USD * IMAGE_SAMPLES;
    expect(charged).toBeCloseTo(0.0573, 6);
    expect(costPerThousand(charged, IMAGE_SAMPLES)).toBeCloseTo(3.82, 6);
  });

  it("projects the published cost of the Mode Privat TEE suite", () => {
    const charged = TEE_SUBNET_COST_USD * 1;
    expect(charged).toBeCloseTo(0.0015, 6);
    expect(costPerThousand(charged, 1)).toBeCloseTo(1.5, 6);
  });

  it("reports the cost a cache replay echoes without charging it again", () => {
    const echoed = TEXT_SUBNET_COST_USD * CACHE_REPLAYS;
    expect(echoed).toBeCloseTo(0.0273, 6);
  });

  it("has no projection when nothing was charged", () => {
    expect(costPerThousand(0, 0)).toBeNull();
    expect(costPerThousand(0.091, 0)).toBeNull();
  });
});

describe("the published run", () => {
  it("keeps the stub answers the published verdicts were measured with", () => {
    expect(STUB_TOKEN_COUNT).toBe(640);
    expect(STUB_RISK_SCORES).toEqual({
      bitmindConfidence: 0.07,
      trishoolScore: 0.11,
      chutesEvidenceRisk: 0.18,
      targonRiskScore: 0.18,
    });
    // Every stub risk score stays below the 0.3 threshold that
    // `apps/core-api/src/consensus.ts` maps to a SAFE verdict.
    expect(Math.max(...Object.values(STUB_RISK_SCORES))).toBeLessThan(0.3);
  });

  it("keeps the published cost figures in the committed report", () => {
    const report = readFileSync(REPORT_PATH, "utf8");
    const costRows = report
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .map((line) =>
        line
          .split("|")
          .map((cell) => cell.trim())
          .filter((cell) => cell.length > 0),
      )
      .filter((cells) => cells.length === 5);

    const rowFor = (suite: string): string[] => {
      const row = costRows.find((cells) => cells[0] === suite);
      expect(row, `no cost row for ${suite} in ${REPORT_PATH}`).toBeDefined();
      return row as string[];
    };

    // Suite, p50 server latency, p95 server latency, cost charged, cost per 1,000.
    const text = rowFor("Text and URL claims");
    expect(text[3]).toBe("0.091000");
    expect(text[4]).toBe("1.820");

    const image = rowFor("Unique images");
    expect(image[3]).toBe("0.057300");
    expect(image[4]).toBe("3.820");

    const tee = rowFor("Mode Privat TEE");
    expect(tee[3]).toBe("0.001500");
    expect(tee[4]).toBe("1.500");

    // A cache hit replays the stored telemetry of the original call, so the
    // cache suite has no server-reported latency of its own.
    const cache = rowFor("Cache-hit replay");
    expect(cache[1]).toBe("n/a");
    expect(cache[2]).toBe("n/a");
    expect(cache[4]).toBe("0.000");

    expect(report).toContain("| Cache-hit replay | none | 0.027300 |");
  });
});
