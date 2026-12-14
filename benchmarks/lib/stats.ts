/**
 * Pure helpers and published constants shared by the benchmark runner and the
 * benchmark tests.
 *
 * `run-benchmark.ts` is a script: importing it starts servers and issues
 * requests. Everything a test needs to assert on therefore lives here, where it
 * can be imported without side effects.
 */

/**
 * Published per-call subnet prices, mirrored from `.env.example`.
 *
 * The runner reads the prices from the environment when they are set and falls
 * back to these defaults, which are the values `.env.example` ships with. The
 * Chutes entry is priced per 1,000 tokens, not per call.
 */
export const DEFAULT_UNIT_PRICE_USD: Record<string, number> = {
  SN34_BITMIND: 0.002,
  SN22_DESEARCH: 0.001,
  SN23_TRISHOOL: 0.0005,
  SN4_TARGON: 0.0015,
  SN64_CHUTES: 0.0005,
};

/**
 * Token count the stub returns for a verdict synthesis.
 *
 * It is the only part of the Chutes cost that moves with the length of the
 * evidence, so it is part of the published cost figures.
 */
export const STUB_TOKEN_COUNT = 640;

/**
 * Risk scores the stub answers with.
 *
 * The published verdict distribution is the consensus over these answers, so
 * they are pinned here and guarded by the benchmark test.
 */
export const STUB_RISK_SCORES = {
  bitmindConfidence: 0.07,
  trishoolScore: 0.11,
  chutesEvidenceRisk: 0.18,
  targonRiskScore: 0.18,
} as const;

/**
 * Nearest-rank percentile.
 *
 * The rank is `ceil(fraction * n)`, counted from one, so with fewer than
 * twenty samples the p95 rank falls on the largest observation.
 */
export function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[rank - 1];
}

/**
 * Cost per 1,000 calls, projected from the cost the API actually charged.
 *
 * `totalUsd` is the sum of the subnet calls that were really made, `calls` the
 * number of verifications those calls covered.
 */
export function costPerThousand(totalUsd: number, calls: number): number | null {
  if (calls <= 0) return null;
  return (totalUsd / calls) * 1000;
}
