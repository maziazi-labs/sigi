import type {
  OverrideCode,
  SubnetSignal,
  VerdictStatus,
} from "@sigi/shared-types";

export interface ConsensusInput {
  contentType: "text" | "url" | "image";
  hasCompanionTextOrUrl?: boolean;
  signals: SubnetSignal[];
}

export interface ConsensusResult {
  status: VerdictStatus;
  rBase: number | null;
  rFinal: number | null;
  trustScore: number | null;
  confidence: number;
  overridesTriggered: OverrideCode[];
}

const PENALTIES: Record<string, number> = {
  SN34_BITMIND: 0.3,
  SN22_DESEARCH: 0.25,
  SN23_TRISHOOL: 0.1,
  SN64_CHUTES: 0.05,
};

function mapRiskToStatus(risk: number): Exclude<VerdictStatus, "UNVERIFIED"> {
  if (risk < 0.3) return "SAFE";
  if (risk < 0.7) return "SUSPICIOUS";
  return "DANGER";
}

export function computeConsensus(input: ConsensusInput): ConsensusResult {
  const byId = new Map(input.signals.map((s) => [s.subnet, s]));
  const sn34 = byId.get("SN34_BITMIND");
  const sn22 = byId.get("SN22_DESEARCH");
  const sn23 = byId.get("SN23_TRISHOOL");
  const sn64 = byId.get("SN64_CHUTES");

  // r_SN22 is only available when both Desearch AND Chutes succeeded
  const rSn22Available =
    sn22?.status === "ok" && sn64?.status === "ok" && sn22.risk_score !== null;
  const rSn22 = rSn22Available ? sn22.risk_score : null;

  const baseWeights =
    input.contentType === "image"
      ? { SN34: 0.45, SN22: 0.35, SN23: 0.2 }
      : { SN34: 0, SN22: 0.55, SN23: 0.45 };

  let weightedSum = 0;
  let weightTotal = 0;

  if (
    baseWeights.SN34 > 0 &&
    sn34?.status === "ok" &&
    sn34.risk_score !== null
  ) {
    weightedSum += baseWeights.SN34 * sn34.risk_score;
    weightTotal += baseWeights.SN34;
  }

  if (baseWeights.SN22 > 0 && rSn22 !== null) {
    weightedSum += baseWeights.SN22 * rSn22;
    weightTotal += baseWeights.SN22;
  }

  if (
    baseWeights.SN23 > 0 &&
    sn23 &&
    (sn23.status === "ok" || sn23.status === "fallback") &&
    sn23.risk_score !== null
  ) {
    const wEff =
      sn23.status === "fallback" ? baseWeights.SN23 * 0.5 : baseWeights.SN23;
    weightedSum += wEff * sn23.risk_score;
    weightTotal += wEff;
  }

  // Guard division-by-zero
  if (weightTotal === 0) {
    return {
      status: "UNVERIFIED",
      rBase: null,
      rFinal: null,
      trustScore: null,
      confidence: 0.0,
      overridesTriggered: ["PRIMARY_SUBNET_UNAVAILABLE"],
    };
  }

  const rBase = weightedSum / weightTotal;
  let rFinal = rBase;
  let forcedStatus: Exclude<VerdictStatus, "UNVERIFIED"> | null = null;
  const overrides: OverrideCode[] = [];

  // 1. MALICIOUS_SCAM_INTENT
  if (
    sn23 &&
    sn23.risk_score !== null &&
    ((sn23.status === "ok" && sn23.risk_score >= 0.85) ||
      (sn23.status === "fallback" && sn23.risk_score >= 0.9))
  ) {
    rFinal = Math.max(rFinal, 0.85);
    forcedStatus = "DANGER";
    overrides.push("MALICIOUS_SCAM_INTENT");
  }

  // 2. HIGH_CONFIDENCE_DEEPFAKE
  if (sn34?.status === "ok" && sn34.risk_score !== null && sn34.risk_score >= 0.85) {
    rFinal = Math.max(rFinal, 0.85);
    forcedStatus = "DANGER";
    overrides.push("HIGH_CONFIDENCE_DEEPFAKE");
  }

  // 3. RECYCLED_MEDIA_CONTEXT
  if (
    input.contentType === "image" &&
    input.hasCompanionTextOrUrl &&
    sn34?.status === "ok" &&
    sn34.risk_score !== null &&
    sn34.risk_score < 0.25 &&
    rSn22 !== null &&
    rSn22 >= 0.75
  ) {
    const sn23High =
      sn23 &&
      (sn23.status === "ok" || sn23.status === "fallback") &&
      sn23.risk_score !== null &&
      sn23.risk_score >= 0.65;
    if (sn23High) {
      rFinal = Math.max(rFinal, 0.78);
      forcedStatus = "DANGER";
    } else {
      rFinal = Math.max(rFinal, 0.62);
      if (forcedStatus !== "DANGER") {
        forcedStatus = "SUSPICIOUS";
      }
    }
    overrides.push("RECYCLED_MEDIA_CONTEXT");
  }

  let status: VerdictStatus = forcedStatus ?? mapRiskToStatus(rFinal);

  // Modality-Gated UNVERIFIED Cap
  const primaryUnavailable =
    (input.contentType === "image" && sn34?.status !== "ok") ||
    ((input.contentType === "text" || input.contentType === "url") &&
      rSn22 === null);

  if (primaryUnavailable) {
    overrides.push("PRIMARY_SUBNET_UNAVAILABLE");
    if (status !== "DANGER") {
      return {
        status: "UNVERIFIED",
        rBase,
        rFinal: null,
        trustScore: null,
        confidence: 0.0,
        overridesTriggered: overrides,
      };
    }
  }

  let penaltySum = 0;
  for (const sig of input.signals) {
    if (
      sig.status === "timeout" ||
      sig.status === "fallback" ||
      sig.status === "circuit_open"
    ) {
      penaltySum += PENALTIES[sig.subnet] ?? 0;
    }
  }
  const confidence = Math.max(0.0, Math.min(1.0, Number((1.0 - penaltySum).toFixed(4))));

  return {
    status,
    rBase,
    rFinal,
    trustScore: Math.round((1 - rFinal) * 100),
    confidence,
    overridesTriggered: overrides,
  };
}
