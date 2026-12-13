import { describe, expect, it } from "vitest";
import {
  buildVerifyRequest,
  guessMimeType,
  validateVerifyInput,
} from "../src/lib/request.js";
import { VerifyRequestSchema } from "@sigi/shared-types";

describe("buildVerifyRequest", () => {
  it("builds a schema-valid text request for the chrome extension surface", () => {
    const request = buildVerifyRequest({ type: "text", text: "  Claim to check  " });
    const parsed = VerifyRequestSchema.safeParse(request);

    expect(parsed.success).toBe(true);
    expect(request.surface).toBe("chrome_extension");
    expect(request.content_type).toBe("text");
    expect(request.options.private_mode_tee).toBe(false);
    expect(request.payload).toEqual({ text: "Claim to check" });
  });

  it("builds a schema-valid url request", () => {
    const request = buildVerifyRequest({
      type: "url",
      url: "https://example.com/article",
    });

    expect(VerifyRequestSchema.safeParse(request).success).toBe(true);
    expect(request.content_type).toBe("url");
  });

  it("builds a schema-valid image request with a guessed MIME type", () => {
    const request = buildVerifyRequest({
      type: "image",
      mediaUrl: "https://cdn.example.com/photo.png?size=large",
      caption: "  protest photo  ",
    });

    expect(VerifyRequestSchema.safeParse(request).success).toBe(true);
    expect(request.content_type).toBe("image");
    expect(request.payload).toMatchObject({
      media_url: "https://cdn.example.com/photo.png?size=large",
      mime_type: "image/png",
      text: "protest photo",
    });
  });

  it("omits empty captions", () => {
    const request = buildVerifyRequest({
      type: "image",
      mediaUrl: "https://cdn.example.com/photo.webp",
    });

    expect(request.payload).not.toHaveProperty("text");
  });
});

describe("guessMimeType", () => {
  it("maps common image extensions", () => {
    expect(guessMimeType("https://a.test/x.PNG")).toBe("image/png");
    expect(guessMimeType("https://a.test/x.webp")).toBe("image/webp");
    expect(guessMimeType("https://a.test/x.jpg")).toBe("image/jpeg");
  });

  it("defaults to jpeg for unknown paths and malformed URLs", () => {
    expect(guessMimeType("https://a.test/image")).toBe("image/jpeg");
    expect(guessMimeType("not a url")).toBe("image/jpeg");
  });
});

describe("validateVerifyInput", () => {
  it("enforces the text cap", () => {
    expect(validateVerifyInput({ type: "text", text: "ab" })).toMatch(/at least 3/);
    expect(
      validateVerifyInput({ type: "text", text: "a".repeat(4001) })
    ).toMatch(/at most 4000/);
    expect(validateVerifyInput({ type: "text", text: "valid claim" })).toBeNull();
  });

  it("rejects non-http(s) URLs", () => {
    expect(validateVerifyInput({ type: "url", url: "javascript:alert(1)" })).toMatch(
      /http\(s\)/
    );
    expect(validateVerifyInput({ type: "url", url: "file:///etc/passwd" })).toMatch(
      /http\(s\)/
    );
    expect(validateVerifyInput({ type: "url", url: "https://example.com" })).toBeNull();
  });

  it("requires an http(s) image URL", () => {
    expect(validateVerifyInput({ type: "image", mediaUrl: "" })).toMatch(/image URL/);
    expect(
      validateVerifyInput({ type: "image", mediaUrl: "data:image/png;base64,AAAA" })
    ).toMatch(/http\(s\)/);
    expect(
      validateVerifyInput({ type: "image", mediaUrl: "https://cdn.test/a.jpg" })
    ).toBeNull();
  });
});
