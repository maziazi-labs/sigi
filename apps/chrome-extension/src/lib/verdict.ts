import type { VerdictStatus } from "@sigi/shared-types";
import { PENDING_TTL_MS } from "./constants.js";

export const STATUS_META: Record<
  VerdictStatus,
  { label: string; color: string; background: string }
> = {
  SAFE: { label: "SAFE", color: "#15803D", background: "#F0FDF4" },
  SUSPICIOUS: { label: "SUSPICIOUS", color: "#B45309", background: "#FFFBEB" },
  DANGER: { label: "DANGER", color: "#B91C1C", background: "#FEF2F2" },
  UNVERIFIED: { label: "UNVERIFIED", color: "#6B7280", background: "#F9FAFB" },
};

/**
 * Returns a normalized href only for http(s) sources. `javascript:`, `data:`,
 * `file:` and malformed URLs are rejected so they can never become anchors.
 */
export function safeExternalUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function formatTrustScore(score: number | null | undefined): string {
  return typeof score === "number" ? `${score}/100` : "—";
}

export function formatRiskScore(score: number | null | undefined): string {
  return typeof score === "number" ? score.toFixed(2) : "—";
}

export function formatLatency(latencyMs: number): string {
  return latencyMs >= 1000
    ? `${(latencyMs / 1000).toFixed(1)}s`
    : `${Math.round(latencyMs)}ms`;
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

export function formatRetryAfter(seconds: number | undefined): string | null {
  if (!seconds || seconds <= 0) return null;
  return `${seconds}s`;
}

export function isStalePending(ts: number, now: number = Date.now()): boolean {
  return now - ts > PENDING_TTL_MS;
}
