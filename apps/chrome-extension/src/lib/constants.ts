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
 * The query names the tab and window it is about, so only the panel that
 * serves that tab may answer it. Every query also carries a `requestId`, so
 * the worker can tell the answers apart instead of trusting whichever panel
 * happens to respond first.
 *
 * Nothing about the mode is written to `chrome.storage.*`, so private mode
 * leaves no storage trace.
 */
export const PRIVATE_MODE_QUERY_MESSAGE = "sigi:private-mode-query";

/** A panel's answer to a private-mode query, scoped to the tab it serves. */
export const PRIVATE_MODE_ANSWER_MESSAGE = "sigi:private-mode-answer";

/** The worker tells the panel that a context-menu payload was not staged. */
export const PENDING_DECLINED_MESSAGE = "sigi:pending-declined";

/** How long the worker waits for the panel to answer a private-mode query. */
export const PRIVATE_MODE_QUERY_TIMEOUT_MS = 2_000;

/**
 * How often the worker repeats a private-mode query while it waits.
 *
 * A panel opened by the same gesture needs a moment to load its listener, so
 * the question is repeated until it is answered.
 */
export const PRIVATE_MODE_QUERY_RETRY_MS = 150;

/** Name of the alarm that purges staged payloads nobody consumed. */
export const STALE_PENDING_ALARM = "sigi:purge-stale-pending";

/** How often the worker wakes up to purge a staged payload that went stale. */
export const STALE_PENDING_PURGE_PERIOD_MINUTES = 1;
