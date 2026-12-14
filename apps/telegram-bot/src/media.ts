/**
 * Media gate for the Telegram Bot (issue #17).
 *
 * Every decision is taken from the Telegram message metadata, so an
 * oversized image or an unsupported video/audio is rejected *before*
 * `getFile` is called. A rejected message therefore never downloads and
 * never burns subnet quota.
 */

/** Image ceiling for the Bot pipeline (SPEC 3.2.1). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Character budget of an inlined (`media_base64`) image (SPEC 3.2.1). */
export const MAX_BASE64_CHARS = 5_500_000;

/** Largest raw image that still fits into the inline base64 budget. */
export const MAX_INLINE_IMAGE_BYTES = Math.floor((MAX_BASE64_CHARS * 3) / 4);

export type MediaKind = "image" | "text" | "url";

export type MediaRejectionReason = "too_large" | "unsupported" | "empty";

export interface MediaFileMeta {
  file_id: string;
  /** Telegram reports the size in bytes; absent means "unknown". */
  file_size?: number;
  mime_type?: string;
}

/**
 * Structural subset of a Telegram message. grammY's `Message` satisfies it,
 * so the gate stays testable without the Telegram runtime.
 */
export interface MediaMessageLike {
  text?: string;
  caption?: string;
  photo?: readonly MediaFileMeta[];
  document?: MediaFileMeta;
  video?: MediaFileMeta;
  audio?: MediaFileMeta;
  voice?: MediaFileMeta;
  animation?: MediaFileMeta;
}

export type MediaDecision =
  | { ok: true; kind: MediaKind; file?: MediaFileMeta }
  | { ok: false; reason: MediaRejectionReason; message: string };

export const MEDIA_MESSAGES = {
  too_large:
    "This image is bigger than 10 MB, so I cannot check it. Please send a smaller one.",
  unsupported:
    "I can only check images, text and links right now. Please send an image, a message or a URL.",
  empty: "There is nothing for me to check in this message.",
} as const;

const URL_PATTERN = /\bhttps?:\/\/\S+/i;

function tooLargeMessage(size: number): string {
  const megabytes = (size / (1024 * 1024)).toFixed(1);
  return `${MEDIA_MESSAGES.too_large} (received ${megabytes} MB)`;
}

/**
 * Size and type check for a single image candidate. The size is read from
 * the Telegram metadata, so nothing is downloaded to learn it.
 */
export function checkImageFile(file: MediaFileMeta): MediaDecision {
  const size = file.file_size;
  if (typeof size === "number" && size > MAX_IMAGE_BYTES) {
    return { ok: false, reason: "too_large", message: tooLargeMessage(size) };
  }
  const mime = file.mime_type?.toLowerCase();
  if (mime && !mime.startsWith("image/")) {
    return {
      ok: false,
      reason: "unsupported",
      message: MEDIA_MESSAGES.unsupported,
    };
  }
  return { ok: true, kind: "image", file };
}

/**
 * Decides what to do with an incoming message, using metadata only.
 *
 * Video, audio, voice notes and animations are outside the MVP scope; an
 * image bigger than 10 MB is refused before a single byte is downloaded.
 */
export function inspectMedia(message: MediaMessageLike): MediaDecision {
  if (message.video || message.audio || message.voice || message.animation) {
    return {
      ok: false,
      reason: "unsupported",
      message: MEDIA_MESSAGES.unsupported,
    };
  }

  if (message.photo && message.photo.length > 0) {
    // Telegram delivers every photo in several sizes; the last one is the
    // largest and therefore the one worth checking.
    return checkImageFile(message.photo[message.photo.length - 1]);
  }

  if (message.document) {
    return checkImageFile(message.document);
  }

  const text = message.text ?? message.caption ?? "";
  if (URL_PATTERN.test(text)) return { ok: true, kind: "url" };
  if (text.trim().length > 0) return { ok: true, kind: "text" };
  return { ok: false, reason: "empty", message: MEDIA_MESSAGES.empty };
}

export type ImageMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface ImagePayload {
  mime_type: ImageMimeType;
  media_base64: string;
}

export type ImagePayloadDecision =
  | { ok: true; payload: ImagePayload }
  | { ok: false; reason: "too_large" | "unsupported"; message: string };

/** MIME types the Core API accepts for an image verification (SPEC 3.2.1). */
export const SUPPORTED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export function isSupportedImageMimeType(mime: string): mime is ImageMimeType {
  return (SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(
    mime.toLowerCase()
  );
}

/**
 * Prepares downloaded bytes for the Core API. Images larger than the inline
 * base64 budget are refused, so the Bot never sends a payload the Core API
 * would reject with `413 MEDIA_TOO_LARGE`, and a MIME type the Core API does
 * not accept is refused for the same reason.
 */
export function buildImagePayload(
  bytes: Uint8Array,
  mimeType: string
): ImagePayloadDecision {
  if (!isSupportedImageMimeType(mimeType)) {
    return {
      ok: false,
      reason: "unsupported",
      message: MEDIA_MESSAGES.unsupported,
    };
  }
  if (bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
    return {
      ok: false,
      reason: "too_large",
      message: `${MEDIA_MESSAGES.too_large} (received ${(
        bytes.byteLength /
        (1024 * 1024)
      ).toFixed(1)} MB)`,
    };
  }
  return {
    ok: true,
    payload: {
      mime_type: mimeType.toLowerCase() as ImageMimeType,
      media_base64: Buffer.from(bytes).toString("base64"),
    },
  };
}
