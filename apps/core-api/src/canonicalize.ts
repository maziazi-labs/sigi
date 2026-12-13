import { createHash } from "node:crypto";

/**
 * Canonical SHA-256 hashing for verification cache keys (SPEC 3.3).
 *
 * Every surface (Telegram, Chrome Extension, MCP) funnels through these
 * helpers so equivalent content always maps to the same cache row.
 */

const TRACKING_PARAMS = new Set(["s", "t", "fbclid", "gclid", "ref"]);

/** Unicode NFC -> trim -> collapse whitespace -> lowercase. */
export function normalizeText(input: string): string {
  return input.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** `text` content hash: SHA-256 of the normalized text. */
export function canonicalText(text: string): string {
  return sha256Hex(normalizeText(text));
}

/**
 * `url` content hash: lowercase scheme/host, drop fragment and tracking
 * params, sort the remaining query params, then append the normalized
 * companion text after a newline.
 */
export function canonicalUrl(rawUrl: string, text = ""): string {
  const url = new URL(rawUrl);
  url.hash = "";

  const kept: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey.startsWith("utm_") || TRACKING_PARAMS.has(normalizedKey)) {
      continue;
    }
    kept.push([key, value]);
  }
  // Sort by key then value so duplicate-key order cannot fork the hash.
  kept.sort(([keyA, valueA], [keyB, valueB]) => {
    if (keyA !== keyB) return keyA < keyB ? -1 : 1;
    if (valueA === valueB) return 0;
    return valueA < valueB ? -1 : 1;
  });

  const search = new URLSearchParams(kept).toString();
  // Userinfo is dropped: verification URLs never carry credentials.
  const canonical = `${url.protocol}//${url.host}${url.pathname}${search ? `?${search}` : ""}`;

  return sha256Hex(`${canonical}\n${normalizeText(text)}`);
}

/** `image` content hash: raw bytes + "\n" + normalized caption. */
export function canonicalImage(bytes: Uint8Array, caption = ""): string {
  const payload = Buffer.concat([
    Buffer.from(bytes),
    Buffer.from(`\n${normalizeText(caption)}`, "utf8"),
  ]);
  return sha256Hex(payload);
}

export interface ImageSourcePayload {
  media_base64?: string;
  media_url?: string;
  text?: string;
}

export type ImageSource =
  | { kind: "base64"; bytes: Buffer }
  | { kind: "url"; url: string };

/**
 * `media_base64` takes precedence over `media_url` (SPEC 3.3). URL bytes are
 * fetched by the caller through the SSRF-guarded egress; this helper only
 * decides which source wins.
 */
export function resolveImageSource(payload: ImageSourcePayload): ImageSource | null {
  // A whitespace-only base64 payload decodes to an empty buffer, so it must
  // not shadow a usable media_url.
  if (payload.media_base64?.trim()) {
    return {
      kind: "base64",
      bytes: Buffer.from(payload.media_base64, "base64"),
    };
  }
  if (payload.media_url) {
    return { kind: "url", url: payload.media_url };
  }
  return null;
}

export type CanonicalizeInput =
  | { content_type: "text"; text: string }
  | { content_type: "url"; url: string; text?: string }
  | { content_type: "image"; bytes: Uint8Array; text?: string };

export function canonicalize(input: CanonicalizeInput): string {
  switch (input.content_type) {
    case "text":
      return canonicalText(input.text);
    case "url":
      return canonicalUrl(input.url, input.text);
    case "image":
      return canonicalImage(input.bytes, input.text);
  }
}
