import { describe, expect, it } from "vitest";
import { VerifyRequestSchema } from "../src/schemas.js";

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
