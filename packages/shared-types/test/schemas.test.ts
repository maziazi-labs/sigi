import { describe, expect, it } from "vitest";
import {
  AutoguardGroupStateSchema,
  AutoguardGroupUpdateSchema,
  AutoguardScanQuotaSchema,
  ErrorResponseSchema,
  QuotaResponseSchema,
  VerifyRequestSchema,
} from "../src/schemas.js";
import { evaluateLocalScamRules } from "../src/fallbackRules.js";

const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";

describe("VerifyRequestSchema", () => {
  it("accepts standard text request", () => {
    const res = VerifyRequestSchema.safeParse({
      request_id: VALID_UUID,
      surface: "telegram",
      content_type: "text",
      payload: { text: "Claim TAO airdrop now" },
    });
    expect(res.success).toBe(true);
  });

  it("rejects private_mode_tee on telegram", () => {
    const res = VerifyRequestSchema.safeParse({
      request_id: VALID_UUID,
      surface: "telegram",
      content_type: "text",
      payload: { text: "Confidential HR transcript" },
      options: { private_mode_tee: true, language: "en" },
    });
    expect(res.success).toBe(false);
  });

  it("rejects private_mode_tee on image", () => {
    const res = VerifyRequestSchema.safeParse({
      request_id: VALID_UUID,
      surface: "chrome_extension",
      content_type: "image",
      payload: {
        media_url: "https://example.com/photo.png",
        mime_type: "image/png",
      },
      options: { private_mode_tee: true, language: "en" },
    });
    expect(res.success).toBe(false);
  });

  it("accepts private_mode_tee for text on chrome_extension", () => {
    const res = VerifyRequestSchema.safeParse({
      request_id: VALID_UUID,
      surface: "chrome_extension",
      content_type: "text",
      payload: { text: "Confidential HR transcript" },
      options: { private_mode_tee: true, language: "en" },
    });
    expect(res.success).toBe(true);
  });
});

describe("ErrorResponseSchema", () => {
  it("accepts the INTERNAL_ERROR code", () => {
    const res = ErrorResponseSchema.safeParse({
      error: { code: "INTERNAL_ERROR", message: "Unexpected internal error" },
    });
    expect(res.success).toBe(true);
  });

  it("accepts the MEDIA_FETCH_FAILED code", () => {
    const res = ErrorResponseSchema.safeParse({
      error: {
        code: "MEDIA_FETCH_FAILED",
        message: "Upstream returned HTTP 403",
      },
    });
    expect(res.success).toBe(true);
  });
});

describe("QuotaResponseSchema", () => {
  const base = {
    bucket_key: "public_demo:1.2.3.4",
    hourly: { used: 0, limit: 10, reset_at_unix: 1_700_000_000 },
    daily: { used: 0, limit: 30, reset_at_unix: 1_700_000_000 },
  };

  it("accepts null for a subnet without a global daily cap", () => {
    const res = QuotaResponseSchema.safeParse({
      ...base,
      global_subnet_remaining: {
        SN34_BITMIND: 100,
        SN22_DESEARCH: 100,
        SN23_TRISHOOL: null,
        SN4_TARGON: 100,
        SN64_CHUTES: 100,
      },
    });
    expect(res.success).toBe(true);
  });

  it("rejects a negative remaining value", () => {
    const res = QuotaResponseSchema.safeParse({
      ...base,
      global_subnet_remaining: {
        SN34_BITMIND: -1,
        SN22_DESEARCH: 100,
        SN23_TRISHOOL: null,
        SN4_TARGON: 100,
        SN64_CHUTES: 100,
      },
    });
    expect(res.success).toBe(false);
  });
});

describe("AutoguardGroupStateSchema", () => {
  it("accepts a group state", () => {
    const res = AutoguardGroupStateSchema.safeParse({
      chat_id: "-1001234567890",
      enabled: true,
      enabled_by_user_id: "111",
      window_date: "2026-12-14",
      scan_count: 3,
    });
    expect(res.success).toBe(true);
  });

  it("rejects a negative scan count", () => {
    const res = AutoguardGroupStateSchema.safeParse({
      chat_id: "-1001234567890",
      enabled: true,
      enabled_by_user_id: "111",
      window_date: "2026-12-14",
      scan_count: -1,
    });
    expect(res.success).toBe(false);
  });
});

describe("AutoguardGroupUpdateSchema", () => {
  it("accepts a toggle with a numeric admin id", () => {
    const res = AutoguardGroupUpdateSchema.safeParse({
      enabled: true,
      enabled_by_user_id: "111",
    });
    expect(res.success).toBe(true);
  });

  it("rejects a toggle without an admin id", () => {
    const res = AutoguardGroupUpdateSchema.safeParse({ enabled: true });
    expect(res.success).toBe(false);
  });

  it("rejects a non-numeric admin id", () => {
    const res = AutoguardGroupUpdateSchema.safeParse({
      enabled: true,
      enabled_by_user_id: "not-a-user-id",
    });
    expect(res.success).toBe(false);
  });
});

describe("AutoguardScanQuotaSchema", () => {
  it("accepts a consumed slot", () => {
    const res = AutoguardScanQuotaSchema.safeParse({
      allowed: true,
      scan_count: 1,
      remaining: 14,
    });
    expect(res.success).toBe(true);
  });

  it("rejects a negative remaining budget", () => {
    const res = AutoguardScanQuotaSchema.safeParse({
      allowed: false,
      scan_count: 15,
      remaining: -1,
    });
    expect(res.success).toBe(false);
  });
});

describe("evaluateLocalScamRules", () => {
  it("scores a seed phrase request above the escalation threshold", () => {
    const res = evaluateLocalScamRules("send me your 12 words seed phrase");
    expect(res.riskScore).toBeGreaterThanOrEqual(0.5);
    expect(res.matchedRules).toContain("SEED_PHRASE");
  });

  it("scores a harmless message low", () => {
    const res = evaluateLocalScamRules("good morning everyone");
    expect(res.riskScore).toBeLessThan(0.5);
    expect(res.matchedRules).toHaveLength(0);
  });
});
