import type { SubnetSignal } from "@sigi/shared-types";

const DEFAULT_BASE_URL = "https://llm.chutes.ai";
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_COST_PER_1K_TOKENS = 0.0005;

export type Language = "id" | "en";

export interface ChutesConfig {
  apiKey: string;
  modelId: string;
  baseUrl?: string;
  timeoutMs?: number;
  costPer1kTokens?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  deadlineSignal?: AbortSignal;
  remainingMs?: number;
}

export interface ChutesInput {
  evidence: string;
  language: Language;
}

export interface ChutesResult {
  evidenceRisk: number | null;
  headline: string;
  reasons: string[];
  signal: SubnetSignal;
}

const FALLBACKS: Record<
  Language,
  { headline: string; reasons: [string, string, string] }
> = {
  id: {
    headline: "Belum dapat diverifikasi otomatis",
    reasons: [
      "Evaluator bukti tidak tersedia pada waktu ini.",
      "Sumber eksternal belum dapat diperiksa.",
      "Periksa sumber primer secara manual sebelum menyebarkan.",
    ],
  },
  en: {
    headline: "Unable to verify automatically",
    reasons: [
      "The evidence evaluator is unavailable right now.",
      "External sources could not be checked.",
      "Verify the primary source manually before sharing.",
    ],
  },
};

const SYSTEM_PROMPTS: Record<Language, string> = {
  id: "Anda evaluator bukti. Nilai potongan bukti mentah dan balas HANYA JSON valid dengan bentuk {\"evidence_risk\": number 0..1, \"headline\": string, \"reasons\": [string, string, string]}. Gunakan Bahasa Indonesia.",
  en: "You are an evidence evaluator. Assess the raw evidence snippet and reply with ONLY valid JSON shaped {\"evidence_risk\": number 0..1, \"headline\": string, \"reasons\": [string, string, string]}. Use English.",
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

function parseVerdict(
  content: unknown
): { evidenceRisk: number; headline: string; reasons: [string, string, string] } | null {
  if (typeof content !== "string") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }

  const body = asRecord(parsed);
  if (!body) return null;

  const risk = body.evidence_risk;
  const headline = body.headline;
  const reasons = body.reasons;
  if (typeof risk !== "number" || !Number.isFinite(risk)) return null;
  if (typeof headline !== "string" || headline.length === 0) return null;
  if (!Array.isArray(reasons) || reasons.length !== 3) return null;
  if (!reasons.every((reason) => typeof reason === "string" && reason.length > 0)) {
    return null;
  }

  return {
    evidenceRisk: clampProbability(risk),
    headline,
    reasons: reasons as [string, string, string],
  };
}

export async function evaluateEvidence(
  input: ChutesInput,
  config: ChutesConfig
): Promise<ChutesResult> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? Date.now;
  const startedAt = now();

  const fallback = (reason: string): ChutesResult => {
    const template = FALLBACKS[input.language];
    return {
      evidenceRisk: null,
      headline: template.headline,
      reasons: [...template.reasons],
      signal: {
        subnet: "SN64_CHUTES",
        status: "fallback",
        risk_score: null,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: 0,
        summary: `Chutes fallback: ${reason}`,
      },
    };
  };

  if (config.remainingMs !== undefined && config.remainingMs < 2_000) {
    return fallback("remaining deadline < 2s");
  }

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
          temperature: 0.1,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM_PROMPTS[input.language] },
            { role: "user", content: input.evidence },
          ],
        }),
        signal,
      }
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const body = asRecord(await response.json());
    const choices = Array.isArray(body?.choices) ? body.choices : [];
    const message = asRecord(asRecord(choices[0])?.message);
    const verdict = parseVerdict(message?.content);
    if (!verdict) {
      throw new Error("response missing structured verdict");
    }

    const usage = asRecord(body?.usage);
    const rawTokens = usage?.total_tokens;
    const totalTokens =
      typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens > 0
        ? rawTokens
        : 0;
    const cost =
      (totalTokens * (config.costPer1kTokens ?? DEFAULT_COST_PER_1K_TOKENS)) / 1000;

    return {
      evidenceRisk: verdict.evidenceRisk,
      headline: verdict.headline,
      reasons: [...verdict.reasons],
      signal: {
        subnet: "SN64_CHUTES",
        status: "ok",
        risk_score: null,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: cost,
        summary: `Chutes evidence_risk=${verdict.evidenceRisk.toFixed(2)}`,
      },
    };
  } catch (error) {
    return fallback(error instanceof Error ? error.message : "unknown error");
  } finally {
    cleanup();
  }
}
