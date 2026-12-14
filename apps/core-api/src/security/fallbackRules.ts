/**
 * The local, `$0` scam heuristics live in `@sigi/shared-types` so the Core
 * API fallback path and the Telegram Bot's tier-1 check (issue #17) score a
 * message identically. This module keeps the historical import path stable.
 */
export {
  evaluateLocalScamRules,
  DEFAULT_LOCAL_RISK_SCORE,
  type FallbackRuleMatch,
  type FallbackRuleName,
} from "@sigi/shared-types";
