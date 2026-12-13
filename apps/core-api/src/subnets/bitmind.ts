import type { SubnetSignal } from "@sigi/shared-types";

const DEFAULT_BASE_URL = "https://api.bitmind.ai";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_COST_USD = 0.002;

export interface BitmindConfig {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  costUsd?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  deadlineSignal?: AbortSignal;
}

export interface BitmindResult {
  syntheticProbability: number | null;
  signal: SubnetSignal;
}

function clampProbability(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function withTimeout(
  timeoutMs: number,
  external?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export async function detectImage(
  image: string,
  config: BitmindConfig
): Promise<BitmindResult> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? Date.now;
  const startedAt = now();
  const { signal, cleanup } = withTimeout(
    config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    config.deadlineSignal
  );

  try {
    // Official docs expose POST /detect-image; SPEC section 9.5 still lists /oracle/v1/detect-image.
    const response = await fetchImpl(`${config.baseUrl ?? DEFAULT_BASE_URL}/detect-image`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ image }),
      signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const body = (await response.json()) as { isAI?: unknown; confidence?: unknown };
    if (typeof body.confidence !== "number" || !Number.isFinite(body.confidence)) {
      throw new Error("response missing confidence");
    }

    const risk = clampProbability(body.confidence);
    return {
      syntheticProbability: risk,
      signal: {
        subnet: "SN34_BITMIND",
        status: "ok",
        risk_score: risk,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: config.costUsd ?? DEFAULT_COST_USD,
        summary: `BitMind isAI=${body.isAI === true} confidence=${risk.toFixed(2)}`,
      },
    };
  } catch (error) {
    return {
      syntheticProbability: null,
      signal: {
        subnet: "SN34_BITMIND",
        status: "timeout",
        risk_score: null,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: 0,
        summary: `BitMind unavailable: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      },
    };
  } finally {
    cleanup();
  }
}
