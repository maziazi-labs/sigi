import { describe, expect, it } from "vitest";
import {
  formatLatency,
  formatRiskScore,
  formatRetryAfter,
  formatTrustScore,
  formatUsd,
  isStalePending,
  safeExternalUrl,
} from "../src/lib/verdict.js";
import { PENDING_TTL_MS } from "../src/lib/constants.js";

describe("safeExternalUrl", () => {
  it("accepts http and https sources", () => {
    expect(safeExternalUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeExternalUrl("http://example.com/a?b=1")).toBe(
      "http://example.com/a?b=1"
    );
  });

  it("rejects script, data, file and malformed URLs", () => {
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(safeExternalUrl("not a url")).toBeNull();
  });
});

describe("verdict formatting", () => {
  it("formats trust scores, including null UNVERIFIED", () => {
    expect(formatTrustScore(90)).toBe("90/100");
    expect(formatTrustScore(null)).toBe("—");
    expect(formatTrustScore(undefined)).toBe("—");
  });

  it("formats risk scores and latency", () => {
    expect(formatRiskScore(0.125)).toBe("0.13");
    expect(formatRiskScore(null)).toBe("—");
    expect(formatLatency(850)).toBe("850ms");
    expect(formatLatency(1612)).toBe("1.6s");
  });

  it("formats USD cost and retry-after", () => {
    expect(formatUsd(0.01234)).toBe("$0.0123");
    expect(formatRetryAfter(42)).toBe("42s");
    expect(formatRetryAfter(0)).toBeNull();
    expect(formatRetryAfter(undefined)).toBeNull();
  });
});

describe("isStalePending", () => {
  it("expires pending context-menu payloads after the TTL", () => {
    const now = 1_000_000;
    expect(isStalePending(now - PENDING_TTL_MS + 1, now)).toBe(false);
    expect(isStalePending(now - PENDING_TTL_MS - 1, now)).toBe(true);
  });
});
