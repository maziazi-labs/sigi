import { resolveApiOrigin } from "./origin.js";

export const PENDING_STORAGE_KEY = "sigi_pending_verification";
export const BYOK_STORAGE_KEY = "sigi_byok_api_key";

/** Pending context-menu payloads older than this are ignored (stale panel). */
export const PENDING_TTL_MS = 2 * 60 * 1000;

/**
 * Build-time overrides keep the checked-in manifest honest for local dev.
 *
 * `resolveApiOrigin` reads the same values the manifest generator uses, so a
 * `.env`-configured origin ends up in both the bundle and `host_permissions`.
 */
export const CORE_API_BASE_URL = resolveApiOrigin(import.meta.env);

/** The public demo key is intentionally public: the server rate-limits it per IP. */
export const PUBLIC_DEMO_API_KEY =
  import.meta.env.VITE_SIGI_PUBLIC_DEMO_KEY ?? "sigi-public-demo-key";

/**
 * Message the service worker sends to ask whether a Sigi panel currently runs
 * in Mode Privat TEE.
 *
 * The toggle lives in React state only, so the panel is the single source of
 * truth and the worker asks it directly instead of caching a copy. An MV3
 * service worker is torn down while idle, so a cached flag would go stale and
 * let the worker stage a context-menu payload — copying selected page text
 * into `chrome.storage.session` — while private mode was still on.
 *
 * Nothing about the mode is written to `chrome.storage.*`, so private mode
 * leaves no storage trace.
 */
export const PRIVATE_MODE_QUERY_MESSAGE = "sigi:private-mode-query";
