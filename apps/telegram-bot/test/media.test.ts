import { describe, expect, it } from "vitest";

import {
  MAX_BASE64_CHARS,
  MAX_IMAGE_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  buildImagePayload,
  inspectMedia,
} from "../src/media.js";

describe("media gate (issue #17)", () => {
  it("rejects an image bigger than 10 MB from metadata alone", () => {
    const decision = inspectMedia({
      photo: [{ file_id: "big", file_size: MAX_IMAGE_BYTES + 1 }],
    });

    expect(decision.ok).toBe(false);
    if (decision.ok) throw new Error("expected a rejection");
    expect(decision.reason).toBe("too_large");
    expect(decision.message).toContain("10 MB");
  });

  it("accepts an image exactly on the 10 MB limit", () => {
    const decision = inspectMedia({
      photo: [{ file_id: "edge", file_size: MAX_IMAGE_BYTES }],
    });

    expect(decision.ok).toBe(true);
  });

  it("checks the largest of the photo sizes Telegram delivers", () => {
    const decision = inspectMedia({
      photo: [
        { file_id: "small", file_size: 1000 },
        { file_id: "large", file_size: MAX_IMAGE_BYTES + 1 },
      ],
    });

    expect(decision.ok).toBe(false);
    if (decision.ok) throw new Error("expected a rejection");
    expect(decision.reason).toBe("too_large");
  });

  it("rejects video, audio, voice notes and animations", () => {
    for (const message of [
      { video: { file_id: "v", file_size: 100 } },
      { audio: { file_id: "a", file_size: 100 } },
      { voice: { file_id: "vo", file_size: 100 } },
      { animation: { file_id: "an", file_size: 100 } },
    ]) {
      const decision = inspectMedia(message);
      expect(decision.ok).toBe(false);
      if (decision.ok) throw new Error("expected a rejection");
      expect(decision.reason).toBe("unsupported");
    }
  });

  it("treats an image document as an image and refuses other documents", () => {
    const image = inspectMedia({
      document: {
        file_id: "doc",
        file_size: 2048,
        mime_type: "image/png",
      },
    });
    expect(image.ok).toBe(true);
    if (!image.ok) throw new Error("expected an image");
    expect(image.kind).toBe("image");

    const pdf = inspectMedia({
      document: {
        file_id: "doc",
        file_size: 2048,
        mime_type: "application/pdf",
      },
    });
    expect(pdf.ok).toBe(false);
    if (pdf.ok) throw new Error("expected a rejection");
    expect(pdf.reason).toBe("unsupported");
  });

  it("rejects an oversized image document", () => {
    const decision = inspectMedia({
      document: {
        file_id: "doc",
        file_size: MAX_IMAGE_BYTES + 1,
        mime_type: "image/jpeg",
      },
    });

    expect(decision.ok).toBe(false);
    if (decision.ok) throw new Error("expected a rejection");
    expect(decision.reason).toBe("too_large");
  });

  it("classifies plain text, links and empty messages", () => {
    const text = inspectMedia({ text: "hello there" });
    expect(text.ok).toBe(true);
    if (!text.ok) throw new Error("expected text");
    expect(text.kind).toBe("text");

    const url = inspectMedia({ text: "see https://example.com/x" });
    expect(url.ok).toBe(true);
    if (!url.ok) throw new Error("expected a url");
    expect(url.kind).toBe("url");

    const caption = inspectMedia({ caption: "look at this" });
    expect(caption.ok).toBe(true);
    if (!caption.ok) throw new Error("expected text");
    expect(caption.kind).toBe("text");

    const empty = inspectMedia({});
    expect(empty.ok).toBe(false);
    if (empty.ok) throw new Error("expected a rejection");
    expect(empty.reason).toBe("empty");
  });

  it("inlines an image that fits the base64 budget", () => {
    const bytes = new Uint8Array(1024);
    const decision = buildImagePayload(bytes, "image/jpeg");

    expect(decision.ok).toBe(true);
    if (!decision.ok) throw new Error("expected a payload");
    expect(decision.payload.mime_type).toBe("image/jpeg");
    expect(decision.payload.media_base64.length).toBeGreaterThan(0);
    expect(decision.payload.media_base64.length).toBeLessThanOrEqual(
      MAX_BASE64_CHARS
    );
    expect(Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4).toBeLessThanOrEqual(
      MAX_BASE64_CHARS
    );
  });

  it("refuses to inline an image larger than the base64 budget", () => {
    const bytes = new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1);
    const decision = buildImagePayload(bytes, "image/png");

    expect(decision.ok).toBe(false);
    if (decision.ok) throw new Error("expected a rejection");
    expect(decision.reason).toBe("too_large");
  });
});

describe("image payload (issue #17)", () => {
  it("refuses a MIME type the Core API does not accept", () => {
    const decision = buildImagePayload(
      new Uint8Array(16),
      "image/heic"
    );

    expect(decision.ok).toBe(false);
    if (decision.ok) throw new Error("expected a rejection");
    expect(decision.reason).toBe("unsupported");
  });

  it("accepts the MIME types the Core API allows", () => {
    for (const mime of ["image/jpeg", "image/png", "image/webp"]) {
      const decision = buildImagePayload(new Uint8Array(16), mime);
      expect(decision.ok).toBe(true);
      if (!decision.ok) throw new Error("expected a payload");
      expect(decision.payload.mime_type).toBe(mime);
    }
  });
});
