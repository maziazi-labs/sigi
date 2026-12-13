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

/**
 * Message the Side Panel sends to the service worker about the Mode Privat
 * TEE toggle.
 *
 * The toggle lives in React state only. The panel broadcasts its state here so
 * the worker can skip staging a context-menu payload while private mode is on
 * — staging would copy selected page text into `chrome.storage.session`.
 * Nothing about the mode is written to `chrome.storage.*`, so private mode
 * leaves no storage trace. The panel identifies itself with `panelId` so one
 * panel closing does not clear another panel's mode.
 */
export const PRIVATE_MODE_STATE_MESSAGE = "sigi:private-mode-state";
