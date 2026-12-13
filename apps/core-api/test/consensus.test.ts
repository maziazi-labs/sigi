import { describe, expect, it } from "vitest";
import type { SubnetSignal } from "@sigi/shared-types";
import { computeConsensus } from "../src/consensus.js";
import { evaluateLocalScamRules } from "../src/security/fallbackRules.js";

function sig(
  subnet: SubnetSignal["subnet"],
  status: SubnetSignal["status"],
  risk_score: number | null
): SubnetSignal {
  return { subnet, status, risk_score, latency_ms: 100, cost_usd: 0, summary: "" };
}

describe("computeConsensus (SPEC Section 9.7 vectors)", () => {
  it("Vector 1: normal text -> SAFE, trustScore 90, confidence 1.0", () => {
    const res = computeConsensus({
      contentType: "text",
      signals: [
        sig("SN34_BITMIND", "skipped", null),
        sig("SN22_DESEARCH", "ok", 0.1),
        sig("SN23_TRISHOOL", "ok", 0.1),
        sig("SN4_TARGON", "skipped", null),
        sig("SN64_CHUTES", "ok", null),
      ],
    });
    expect(res.status).toBe("SAFE");
    expect(res.trustScore).toBe(90);
    expect(res.confidence).toBe(1.0);
    expect(res.overridesTriggered).toEqual([]);
  });

  it("Vector 2: RECYCLED_MEDIA_CONTEXT non-scam -> SUSPICIOUS, rFinal 0.62, trustScore 38", () => {
    const res = computeConsensus({
      contentType: "image",
      hasCompanionTextOrUrl: true,
      signals: [
        sig("SN34_BITMIND", "ok", 0.1),
        sig("SN22_DESEARCH", "ok", 0.8),
        sig("SN23_TRISHOOL", "ok", 0.2),
        sig("SN4_TARGON", "skipped", null),
        sig("SN64_CHUTES", "ok", null),
      ],
    });
    expect(res.status).toBe("SUSPICIOUS");
    expect(res.rFinal).toBe(0.62);
    expect(res.trustScore).toBe(38);
    expect(res.overridesTriggered).toEqual(["RECYCLED_MEDIA_CONTEXT"]);
  });

  it("Vector 3: RECYCLED_MEDIA_CONTEXT + scam -> DANGER, rFinal 0.78, trustScore 22", () => {
    const res = computeConsensus({
      contentType: "image",
      hasCompanionTextOrUrl: true,
      signals: [
        sig("SN34_BITMIND", "ok", 0.1),
        sig("SN22_DESEARCH", "ok", 0.8),
        sig("SN23_TRISHOOL", "ok", 0.7),
        sig("SN4_TARGON", "skipped", null),
        sig("SN64_CHUTES", "ok", null),
      ],
    });
    expect(res.status).toBe("DANGER");
    expect(res.rFinal).toBe(0.78);
    expect(res.trustScore).toBe(22);
    expect(res.overridesTriggered).toEqual(["RECYCLED_MEDIA_CONTEXT"]);
  });

  it("Vector 4: Chutes timeout on text -> UNVERIFIED (no false-SAFE)", () => {
    const res = computeConsensus({
      contentType: "text",
      signals: [
        sig("SN34_BITMIND", "skipped", null),
        sig("SN22_DESEARCH", "ok", 0.1),
        sig("SN23_TRISHOOL", "ok", 0.1),
        sig("SN4_TARGON", "skipped", null),
        sig("SN64_CHUTES", "timeout", null),
      ],
    });
    expect(res.status).toBe("UNVERIFIED");
    expect(res.trustScore).toBeNull();
    expect(res.confidence).toBe(0.0);
    expect(res.overridesTriggered).toEqual(["PRIMARY_SUBNET_UNAVAILABLE"]);
  });

  it("Vector 5: Image without caption + BitMind timeout -> UNVERIFIED (no NaN)", () => {
    const res = computeConsensus({
      contentType: "image",
      hasCompanionTextOrUrl: false,
      signals: [
        sig("SN34_BITMIND", "timeout", null),
        sig("SN22_DESEARCH", "skipped", null),
        sig("SN23_TRISHOOL", "skipped", null),
        sig("SN4_TARGON", "skipped", null),
        sig("SN64_CHUTES", "skipped", null),
      ],
    });
    expect(res.status).toBe("UNVERIFIED");
    expect(res.trustScore).toBeNull();
    expect(res.confidence).toBe(0.0);
  });

  it("Vector 6: Trishool fallback seed phrase -> DANGER + MALICIOUS_SCAM_INTENT", () => {
    const fallback = evaluateLocalScamRules("Please enter your 12 words seed phrase to claim");
    expect(fallback.riskScore).toBe(0.9);
    const res = computeConsensus({
      contentType: "text",
      signals: [
        sig("SN34_BITMIND", "skipped", null),
        sig("SN22_DESEARCH", "ok", 0.2),
        sig("SN23_TRISHOOL", "fallback", fallback.riskScore),
        sig("SN4_TARGON", "skipped", null),
        sig("SN64_CHUTES", "ok", null),
      ],
    });
    expect(res.status).toBe("DANGER");
    expect(res.overridesTriggered).toContain("MALICIOUS_SCAM_INTENT");
  });
});
