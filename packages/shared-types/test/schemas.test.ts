import { describe, expect, it } from "vitest";
import {
  ErrorResponseSchema,
  QuotaResponseSchema,
  VerifyRequestSchema,
} from "../src/schemas.js";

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
