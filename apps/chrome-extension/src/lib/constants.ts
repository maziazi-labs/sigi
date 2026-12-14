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

/**
 * How long the worker waits for the Side Panel to answer the private-mode
 * query before it gives up and stages nothing.
 *
 * The panel is opened by the very click that triggers the query, so it is
 * usually still loading. The worker therefore retries until the panel answers
 * or the deadline passes. When the deadline passes the worker stages nothing:
 * an unanswered query is not a "not private" answer.
 */
export const PRIVATE_MODE_QUERY_DEADLINE_MS = 1500;

/** Pause between two private-mode queries while the panel is still loading. */
export const PRIVATE_MODE_QUERY_RETRY_MS = 100;

/**
 * Alarm that purges a staged context-menu payload nobody consumed.
 *
 * `PENDING_TTL_MS` was only consulted when the panel read the payload, so a
 * payload whose panel was never opened stayed in `chrome.storage.session`
 * until the browser restarted. The alarm makes the worker sweep it on its own.
 */
export const PENDING_PURGE_ALARM = "sigi:purge-stale-pending";

/** How often the worker sweeps for a stale staged payload. */
export const PENDING_PURGE_PERIOD_MINUTES = 1;
