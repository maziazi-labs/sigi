import type { VerifyRequest } from "@sigi/shared-types";
import type { VerifyInput } from "./types.js";

export const MAX_TEXT_LENGTH = 4000;
export const MAX_URL_LENGTH = 2048;

export type ImageMimeType = "image/jpeg" | "image/png" | "image/webp";

/** Best-effort MIME hint; the Core API still verifies magic bytes server-side. */
export function guessMimeType(url: string): ImageMimeType {
  const pathname = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  })();

  if (pathname.endsWith(".png")) return "image/png";
  if (pathname.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export const PRIVATE_TEE_TEXT_ONLY_MESSAGE =
  "Private Mode TEE accepts text only. Switch to Text or turn Private Mode off.";

export interface RequestOptions {
  /** Mode Privat TEE: text-only, never persisted on this device. */
  privateModeTee?: boolean;
}

/** Client-side mirror of the Core API hard caps; SSRF enforcement stays server-side. */
export function validateVerifyInput(
  input: VerifyInput,
  options: RequestOptions = {}
): string | null {
  if (options.privateModeTee && input.type !== "text") {
    return PRIVATE_TEE_TEXT_ONLY_MESSAGE;
  }

  switch (input.type) {
    case "text": {
      const text = input.text?.trim() ?? "";
      if (text.length < 3) return "Enter at least 3 characters to verify.";
      if (text.length > MAX_TEXT_LENGTH)
        return `Text must be at most ${MAX_TEXT_LENGTH} characters.`;
      return null;
    }
    case "url": {
      const url = input.url?.trim() ?? "";
      if (!url) return "Enter a URL to verify.";
      if (url.length > MAX_URL_LENGTH)
        return `URL must be at most ${MAX_URL_LENGTH} characters.`;
      if (!isHttpUrl(url)) return "Only http(s) URLs can be verified.";
      return null;
    }
    case "image": {
      const mediaUrl = input.mediaUrl?.trim() ?? "";
      if (!mediaUrl) return "Enter an image URL to verify.";
      if (mediaUrl.length > MAX_URL_LENGTH)
        return `Image URL must be at most ${MAX_URL_LENGTH} characters.`;
      if (!isHttpUrl(mediaUrl))
        return "Unsupported image source: only http(s) image URLs can be verified. A canvas, data-URI or blob image cannot be sent — copy the image URL instead.";
      if ((input.caption?.length ?? 0) > MAX_TEXT_LENGTH)
        return `Caption must be at most ${MAX_TEXT_LENGTH} characters.`;
      return null;
    }
  }
}

export function buildVerifyRequest(
  input: VerifyInput,
  options: RequestOptions = {}
): VerifyRequest {
  const privateModeTee = options.privateModeTee === true;
  if (privateModeTee && input.type !== "text") {
    throw new Error(PRIVATE_TEE_TEXT_ONLY_MESSAGE);
  }

  const base = {
    request_id: crypto.randomUUID(),
    surface: "chrome_extension" as const,
    options: { private_mode_tee: privateModeTee, language: "id" as const },
  };

  switch (input.type) {
    case "text":
      return {
        ...base,
        content_type: "text",
        payload: { text: input.text?.trim() ?? "" },
      };
    case "url":
      return {
        ...base,
        content_type: "url",
        payload: { url: input.url?.trim() ?? "" },
      };
    case "image": {
      const mediaUrl = input.mediaUrl?.trim() ?? "";
      const caption = input.caption?.trim();
      return {
        ...base,
        content_type: "image",
        payload: {
          media_url: mediaUrl,
          mime_type: guessMimeType(mediaUrl),
          ...(caption ? { text: caption } : {}),
        },
      };
    }
  }
}
