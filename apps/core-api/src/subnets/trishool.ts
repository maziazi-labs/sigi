import type { SubnetSignal } from "@sigi/shared-types";
import { evaluateLocalScamRules } from "../security/fallbackRules.js";

const DEFAULT_BASE_URL = "https://api.trishool.ai";
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_COST_USD = 0.0005;

export interface TrishoolConfig {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  costUsd?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  deadlineSignal?: AbortSignal;
}

export interface TrishoolResult {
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function readRisk(value: unknown): number | null {
  const body = asRecord(value);
  if (!body) return null;
  for (const key of ["score", "risk_score", "unsafe_score"]) {
    const candidate = body[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return clampProbability(candidate);
    }
  }
  if (typeof body.flagged === "boolean") {
    return body.flagged ? 0.9 : 0.1;
  }
  return null;
}

export async function guardText(
  text: string,
  config: TrishoolConfig
): Promise<TrishoolResult> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? Date.now;
  const startedAt = now();
  const { signal, cleanup } = withTimeout(
    config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    config.deadlineSignal
  );

  try {
    const response = await fetchImpl(`${config.baseUrl ?? DEFAULT_BASE_URL}/v1/guard`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const risk = readRisk(await response.json());
    if (risk === null) {
      throw new Error("response missing risk score");
    }

    return {
      signal: {
        subnet: "SN23_TRISHOOL",
        status: "ok",
        risk_score: risk,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: config.costUsd ?? DEFAULT_COST_USD,
        summary: `Trishool risk=${risk.toFixed(2)}`,
      },
    };
  } catch (error) {
    const local = evaluateLocalScamRules(text);
    return {
      signal: {
        subnet: "SN23_TRISHOOL",
        status: "fallback",
        risk_score: local.riskScore,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: 0,
        summary: `Trishool fallback (${
          local.matchedRules.join(", ") || "no rule match"
        }): ${error instanceof Error ? error.message : "unknown error"}`,
      },
    };
  } finally {
    cleanup();
  }
}
