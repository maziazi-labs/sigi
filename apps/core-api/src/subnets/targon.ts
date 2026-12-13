import type { SubnetId, SubnetSignal, VerdictCard } from "@sigi/shared-types";

const DEFAULT_BASE_URL = "https://api.targon.com";
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_COST_USD = 0.0015;
const TEE_CONFIDENCE = 0.85;

export class PrivateTeeUnavailableError extends Error {
  readonly code = "PRIVATE_TEE_UNAVAILABLE" as const;
  readonly httpStatus = 503 as const;

  constructor(reason: string) {
    super(`PRIVATE_TEE_UNAVAILABLE: ${reason}`);
    this.name = "PrivateTeeUnavailableError";
  }
}

export interface TargonConfig {
  apiKey: string;
  modelId: string;
  baseUrl?: string;
  timeoutMs?: number;
  costUsd?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  deadlineSignal?: AbortSignal;
  circuitOpen?: boolean;
}

export interface TargonInput {
  requestId: string;
  text: string;
  language: "id" | "en";
}

export interface TargonResult {
  verdictCard: VerdictCard;
  riskScore: number;
}

const SYSTEM_PROMPTS: Record<TargonInput["language"], string> = {
  id: "Anda verifikator teks di dalam TEE. Balas HANYA JSON valid dengan bentuk {\"risk_score\": number 0..1, \"headline\": string, \"reasons\": [string, string, string]}. Gunakan Bahasa Indonesia. risk_score tinggi berarti konten berisiko menipu.",
  en: "You are a text verifier inside a TEE. Reply with ONLY valid JSON shaped {\"risk_score\": number 0..1, \"headline\": string, \"reasons\": [string, string, string]}. Use English. A high risk_score means the content is likely deceptive.",
};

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

function parseTeeVerdict(content: unknown): {
  riskScore: number;
  headline: string;
  reasons: [string, string, string];
} | null {
  if (typeof content !== "string") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }

  const body = asRecord(parsed);
  if (!body) return null;

  const risk = body.risk_score;
  const headline = body.headline;
  const reasons = body.reasons;
  if (typeof risk !== "number" || !Number.isFinite(risk)) return null;
  if (typeof headline !== "string" || headline.length === 0) return null;
  if (!Array.isArray(reasons) || reasons.length !== 3) return null;
  if (!reasons.every((reason) => typeof reason === "string" && reason.length > 0)) {
    return null;
  }

  return {
    riskScore: clampProbability(risk),
    headline,
    reasons: reasons as [string, string, string],
  };
}

function skipped(subnet: SubnetId): SubnetSignal {
  return {
    subnet,
    status: "skipped",
    risk_score: null,
    latency_ms: 0,
    cost_usd: 0,
    summary: "Private Mode TEE: not called",
  };
}

function statusFor(risk: number): "SAFE" | "SUSPICIOUS" | "DANGER" {
  if (risk < 0.3) return "SAFE";
  if (risk < 0.7) return "SUSPICIOUS";
  return "DANGER";
}

export function redactPayload(payload: unknown, privateModeTee: boolean): unknown {
  return privateModeTee ? "[REDACTED]" : payload;
}

export async function verifyPrivate(
  input: TargonInput,
  config: TargonConfig
): Promise<TargonResult> {
  if (config.circuitOpen) {
    throw new PrivateTeeUnavailableError("Targon circuit open");
  }

  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? Date.now;
  const startedAt = now();
  const { signal, cleanup } = withTimeout(
    config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    config.deadlineSignal
  );

  try {
    const response = await fetchImpl(
      `${config.baseUrl ?? DEFAULT_BASE_URL}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: config.modelId,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM_PROMPTS[input.language] },
            { role: "user", content: input.text },
          ],
        }),
        signal,
      }
    );
    if (!response.ok) {
      throw new Error(`Targon HTTP ${response.status}`);
    }

    const body = asRecord(await response.json());
    const choices = Array.isArray(body?.choices) ? body.choices : [];
    const message = asRecord(asRecord(choices[0])?.message);
    const verdict = parseTeeVerdict(message?.content);
    if (!verdict) {
      throw new Error("Targon response missing structured verdict");
    }

    const latency = Math.max(0, Math.round(now() - startedAt));
    const cost = config.costUsd ?? DEFAULT_COST_USD;
    return {
      riskScore: verdict.riskScore,
      verdictCard: {
        schema_version: "2.1.0",
        request_id: input.requestId,
        content_hash: null,
        cached: false,
        private_mode_used: true,
        verdict: {
          status: statusFor(verdict.riskScore),
          trust_score: Math.round((1 - verdict.riskScore) * 100),
          confidence: TEE_CONFIDENCE,
          overrides_triggered: [],
          headline: verdict.headline,
          reasons: [...verdict.reasons],
        },
        sources: [],
        signals: [
          skipped("SN34_BITMIND"),
          skipped("SN22_DESEARCH"),
          skipped("SN23_TRISHOOL"),
          {
            subnet: "SN4_TARGON",
            status: "ok",
            risk_score: verdict.riskScore,
            latency_ms: latency,
            cost_usd: cost,
            summary: `Targon TEE risk=${verdict.riskScore.toFixed(2)}`,
          },
          skipped("SN64_CHUTES"),
        ],
        telemetry: {
          total_latency_ms: latency,
          estimated_cost_usd: cost,
        },
      },
    };
  } catch (error) {
    if (error instanceof PrivateTeeUnavailableError) throw error;
    throw new PrivateTeeUnavailableError(
      error instanceof Error ? error.message : "unknown error"
    );
  } finally {
    cleanup();
  }
}
