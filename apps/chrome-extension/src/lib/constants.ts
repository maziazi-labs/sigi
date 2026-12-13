/**
 * Storage keys and client defaults shared by the service worker and Side Panel.
 *
 * `chrome.storage.session` is the only place a non-TEE pending verification is
 * stored. Mode Privat TEE content never touches `chrome.storage.*`.
 */
export const PENDING_STORAGE_KEY = "sigi_pending_verification";
export const BYOK_STORAGE_KEY = "sigi_byok_api_key";

/** Pending context-menu payloads older than this are ignored (stale panel). */
export const PENDING_TTL_MS = 2 * 60 * 1000;

/** Build-time overrides keep the checked-in manifest honest for local dev. */
export const CORE_API_BASE_URL =
  import.meta.env.VITE_SIGI_CORE_API_URL ?? "https://api.sigi.app";

/** The public demo key is intentionally public: the server rate-limits it per IP. */
export const PUBLIC_DEMO_API_KEY =
  import.meta.env.VITE_SIGI_PUBLIC_DEMO_KEY ?? "sigi-public-demo-key";
