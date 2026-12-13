export type ContentType = "text" | "url" | "image";

/**
 * Payload written by the service worker into `chrome.storage.session` under
 * `sigi_pending_verification`. Never used for Mode Privat TEE content.
 */
export interface PendingVerification {
  type: ContentType;
  text?: string;
  url?: string;
  media_url?: string;
  ts: number;
}

/** Input accepted by the Side Panel verification form. */
export interface VerifyInput {
  type: ContentType;
  text?: string;
  url?: string;
  mediaUrl?: string;
  caption?: string;
}
