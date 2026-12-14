/**
 * Local, `$0` scam heuristics (SPEC 3.2.5).
 *
 * The rules live in the shared contract package so the Core API fallback path
 * and the Telegram Bot's tier-1 check score a message identically. The Bot
 * runs this check *before* escalating, so it never spends subnet quota.
 */

export type FallbackRuleName =
  | "SEED_PHRASE"
  | "WALLET_DRAINER"
  | "IMPERSONATION";

export interface FallbackRuleMatch {
  rule: FallbackRuleName;
  score: number;
}

const RULES: ReadonlyArray<{
  rule: FallbackRuleName;
  score: number;
  regex: RegExp;
}> = [
  {
    rule: "SEED_PHRASE",
    score: 0.9,
    regex: /(seed\s*phrase|recovery\s*phrase|12\s*words|24\s*words|private\s*key|mnemonic)/i,
  },
  {
    rule: "WALLET_DRAINER",
    score: 0.8,
    regex: /(claim\s*(now|airdrop)|connect\s*wallet\s*urgently|sync\s*wallet|validate\s*wallet|double\s*your\s*(eth|btc|sol|tao))/i,
  },
  {
    rule: "IMPERSONATION",
    score: 0.6,
    regex: /(official\s*admin\s*dm|account\s*will\s*be\s*suspended|act\s*within\s*\d+\s*(min|hour)|guaranteed\s*\d+x)/i,
  },
];

/** Risk score assigned when no rule matches. */
export const DEFAULT_LOCAL_RISK_SCORE = 0.1;

export function evaluateLocalScamRules(text: string): {
  riskScore: number;
  matchedRules: FallbackRuleName[];
} {
  const matched: FallbackRuleMatch[] = [];
  for (const item of RULES) {
    if (item.regex.test(text)) {
      matched.push({ rule: item.rule, score: item.score });
    }
  }
  if (matched.length === 0) {
    return { riskScore: DEFAULT_LOCAL_RISK_SCORE, matchedRules: [] };
  }
  return {
    riskScore: Math.max(...matched.map((m) => m.score)),
    matchedRules: matched.map((m) => m.rule),
  };
}
