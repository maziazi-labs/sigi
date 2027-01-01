/**
 * The public Core API origin every Sigi surface defaults to when no
 * environment override is set.
 *
 * `.example` is a reserved, non-routable name on purpose: there is no public
 * Core API deployment yet, so a release build must take the deployed origin
 * from `SIGI_CORE_API_ORIGIN` (`.github/workflows/release-products.yml`)
 * instead of shipping a hostname that pretends to exist.
 */
export const DEFAULT_CORE_API_ORIGIN = "https://api.sigi.example";
