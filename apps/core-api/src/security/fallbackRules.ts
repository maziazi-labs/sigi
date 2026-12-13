export interface FallbackRuleMatch {
  rule: "SEED_PHRASE" | "WALLET_DRAINER" | "IMPERSONATION";
  score: number;
}

const RULES: Array<{ rule: FallbackRuleMatch["rule"]; score: number; regex: RegExp }> = [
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

export function evaluateLocalScamRules(text: string): {
  riskScore: number;
  matchedRules: FallbackRuleMatch["rule"][];
} {
  const matched: FallbackRuleMatch[] = [];
  for (const item of RULES) {
    if (item.regex.test(text)) {
      matched.push({ rule: item.rule, score: item.score });
    }
  }
  if (matched.length === 0) {
    return { riskScore: 0.1, matchedRules: [] };
  }
  return {
    riskScore: Math.max(...matched.map((m) => m.score)),
    matchedRules: matched.map((m) => m.rule),
  };
}
