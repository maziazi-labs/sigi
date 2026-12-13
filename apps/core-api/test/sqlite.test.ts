import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalImage,
  canonicalText,
  canonicalUrl,
  canonicalize,
  normalizeText,
  resolveImageSource,
} from "../src/canonicalize.js";
import {
  DEFAULT_CACHE_TTL_SECONDS,
  SqliteStore,
  shouldConsumeQuota,
  utcDateWindow,
  utcHourWindow,
} from "../src/db/sqlite.js";

const START = 1_700_000_000; // 2023-11-14T22:13:20Z

describe("canonicalize (SPEC 3.3)", () => {
  it("normalizes Unicode NFC, trims, collapses whitespace, lowercases", () => {
    expect(normalizeText("  Cafe\u0301 \t\n  HOUSE  ")).toBe("café house");
    expect(canonicalText("  Hello \t WORLD ")).toBe(canonicalText("hello world"));
    expect(canonicalText("hello world")).toBe(
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
    );
  });

  it("text: emoji and accented equivalents hash identically", () => {
    expect(canonicalText("CAFÉ")).toBe(canonicalText("café"));
    expect(canonicalText("Héllo 👋🏻")).toBe(canonicalText("  héllo   👋🏻 "));
    expect(canonicalText("abc")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("url: lowercases scheme/host, strips fragment and tracking params", () => {
    const dirty =
      "HTTPS://Example.COM/Path?utm_source=newsletter&b=2&s=share&t=ts&fbclid=f#fragment";
    const clean = "https://example.com/Path?b=2";
    expect(canonicalUrl(dirty)).toBe(canonicalUrl(clean));
  });

  it("url: sorts query params, including duplicate keys", () => {
    expect(canonicalUrl("https://example.com/x?b=2&a=3&a=1")).toBe(
      canonicalUrl("https://example.com/x?a=1&a=3&b=2")
    );
  });

  it("url: appends normalized companion caption", () => {
    const url = "https://example.com/post?id=7&utm_medium=social";
    expect(canonicalUrl(url, "  Breaking \t NEWS ")).toBe(
      canonicalUrl("https://example.com/post?id=7", "breaking news")
    );
    expect(canonicalUrl(url)).toBe(canonicalUrl(url, "   "));
    expect(canonicalUrl(url, "caption a")).not.toBe(canonicalUrl(url, "caption b"));
  });

  it("url: gclid, ref, s and t are all stripped case-insensitively", () => {
    expect(
      canonicalUrl(
        "https://example.com/a?UTM_Campaign=x&GCLID=1&Ref=2&S=3&T=4&keep=ok"
      )
    ).toBe(canonicalUrl("https://example.com/a?keep=ok"));
  });

  it("image: hashes raw bytes plus normalized caption", () => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    expect(canonicalImage(bytes)).toBe(canonicalImage(Buffer.from(bytes), "   "));
    expect(canonicalImage(bytes, "Cafe\u0301")).toBe(
      canonicalImage(bytes, "CAFÉ")
    );
    expect(canonicalImage(bytes, "caption a")).not.toBe(
      canonicalImage(bytes, "caption b")
    );
    expect(canonicalImage(bytes)).not.toBe(
      canonicalImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    );
  });

  it("image: media_base64 takes precedence over media_url", () => {
    const bytes = Buffer.from([1, 2, 3, 4]);
    const encoded = bytes.toString("base64");

    const base64Source = resolveImageSource({
      media_base64: encoded,
      media_url: "https://example.com/image.png",
    });
    expect(base64Source?.kind).toBe("base64");
    if (base64Source?.kind === "base64") {
      expect(base64Source.bytes.equals(bytes)).toBe(true);
    }

    expect(
      resolveImageSource({ media_url: "https://example.com/image.png" })
    ).toEqual({ kind: "url", url: "https://example.com/image.png" });
    expect(resolveImageSource({})).toBeNull();
  });

  it("image: a whitespace-only base64 payload does not shadow media_url", () => {
    expect(
      resolveImageSource({
        media_base64: "   ",
        media_url: "https://example.com/image.png",
      })
    ).toEqual({ kind: "url", url: "https://example.com/image.png" });
  });

  it("dispatches every content type", () => {
    const bytes = Buffer.from("image-bytes");
    expect(canonicalize({ content_type: "text", text: "Hello" })).toBe(
      canonicalText("Hello")
    );
    expect(
      canonicalize({ content_type: "url", url: "https://e.com/x", text: "Hi" })
    ).toBe(canonicalUrl("https://e.com/x", "Hi"));
    expect(
      canonicalize({ content_type: "image", bytes, text: "Cap" })
    ).toBe(canonicalImage(bytes, "Cap"));
  });

  it("formats UTC hourly and daily windows", () => {
    expect(utcHourWindow(START)).toBe("2023-11-14T22");
    expect(utcDateWindow(START)).toBe("2023-11-14");
  });
});

describe("SqliteStore (SPEC 9.3)", () => {
  let dir: string;
  let dbPath: string;
  let clock: number;
  let store: SqliteStore;

  beforeEach(() => {
    clock = START;
    dir = mkdtempSync(join(tmpdir(), "sigi-sqlite-"));
    dbPath = join(dir, "sigi.db");
    store = new SqliteStore({
      path: dbPath,
      now: () => clock,
      pruneIntervalMs: 60_000,
    });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("enables WAL and a 5000ms busy timeout", () => {
    expect(String(store.db.pragma("journal_mode", { simple: true }))).toBe("wal");
    expect(Number(store.db.pragma("busy_timeout", { simple: true }))).toBe(5000);
  });

  it("creates all five tables", () => {
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    expect(tables).toEqual(
      expect.arrayContaining([
        "verification_cache",
        "rate_limit_hourly",
        "quota_ledger",
        "global_subnet_usage",
        "autoguard_groups",
      ])
    );
  });

  it("round-trips a cached verdict with integer Unix-second timestamps", () => {
    store.setCachedVerdict("hash-1", "id", { verdict: { status: "SAFE" } });

    const cached = store.getCachedVerdict<{ verdict: { status: string } }>(
      "hash-1",
      "id"
    );
    expect(cached?.verdict.verdict.status).toBe("SAFE");
    expect(cached?.expires_at).toBe(START + DEFAULT_CACHE_TTL_SECONDS);
    expect(Number.isInteger(cached?.created_at)).toBe(true);
    expect(cached?.last_accessed_at).toBe(START);
    expect(store.getCachedVerdict("hash-1", "en")).toBeNull();
  });

  it("survives a restart on the same file", () => {
    store.setCachedVerdict("persisted", "en", { status: "DANGER" });
    store.close();

    store = new SqliteStore({
      path: dbPath,
      now: () => clock,
      pruneIntervalMs: 60_000,
    });
    expect(store.getCachedVerdict("persisted", "en")?.verdict).toEqual({
      status: "DANGER",
    });
  });

  it("expires cache entries after the TTL and deletes them", () => {
    store.setCachedVerdict("stale", "id", { ok: true });
    clock += DEFAULT_CACHE_TTL_SECONDS + 1;

    expect(store.getCachedVerdict("stale", "id")).toBeNull();
    const { count } = store.db
      .prepare("SELECT COUNT(*) AS count FROM verification_cache")
      .get() as { count: number };
    expect(count).toBe(0);
  });

  it("evicts the least-recently-used row past the cap", () => {
    store.close();
    store = new SqliteStore({
      path: dbPath,
      now: () => clock,
      maxCacheRows: 2,
      pruneIntervalMs: 60_000,
    });

    store.setCachedVerdict("a", "id", { value: "a" });
    clock += 1;
    store.setCachedVerdict("b", "id", { value: "b" });
    clock += 1;
    expect(store.getCachedVerdict("a", "id")).not.toBeNull(); // touch a
    clock += 1;
    store.setCachedVerdict("c", "id", { value: "c" });

    expect(store.getCachedVerdict("a", "id")).not.toBeNull();
    expect(store.getCachedVerdict("b", "id")).toBeNull();
    expect(store.getCachedVerdict("c", "id")).not.toBeNull();
  });

  it("prunes expired rows when invoked", () => {
    store.close();
    store = new SqliteStore({
      path: dbPath,
      now: () => clock,
      cacheTtlSeconds: 10,
      pruneIntervalMs: 60_000,
    });

    store.setCachedVerdict("short-lived", "id", { ok: true });
    clock += 11;
    store.pruneCache();

    const { count } = store.db
      .prepare("SELECT COUNT(*) AS count FROM verification_cache")
      .get() as { count: number };
    expect(count).toBe(0);
  });

  it("increments hourly rate limits per UTC hour window", () => {
    expect(store.incrementHourlyRateLimit("public_demo:1.2.3.4")).toBe(1);
    expect(store.incrementHourlyRateLimit("public_demo:1.2.3.4")).toBe(2);
    expect(store.getHourlyRateLimit("public_demo:1.2.3.4")).toBe(2);
    expect(store.getHourlyRateLimit("public_demo:9.9.9.9")).toBe(0);

    clock += 3_600;
    expect(store.getHourlyRateLimit("public_demo:1.2.3.4")).toBe(0);
    expect(store.incrementHourlyRateLimit("public_demo:1.2.3.4")).toBe(1);
  });

  it("increments daily quotas per UTC date and records last_request_at", () => {
    expect(store.incrementDailyQuota("tg:42")).toBe(1);
    clock += 5;
    expect(store.incrementDailyQuota("tg:42")).toBe(2);
    expect(store.getDailyQuota("tg:42")).toBe(2);

    const row = store.db
      .prepare(
        "SELECT last_request_at FROM quota_ledger WHERE bucket_key = ? AND window_date = ?"
      )
      .get("tg:42", utcDateWindow(clock)) as { last_request_at: number };
    expect(row.last_request_at).toBe(clock);

    clock += 86_400;
    expect(store.getDailyQuota("tg:42")).toBe(0);
    expect(store.incrementDailyQuota("tg:42")).toBe(1);
  });

  it("increments global subnet usage per UTC date", () => {
    expect(store.incrementGlobalSubnetUsage("SN34_BITMIND")).toBe(1);
    expect(store.incrementGlobalSubnetUsage("SN34_BITMIND")).toBe(2);
    expect(store.getGlobalSubnetUsage("SN34_BITMIND")).toBe(2);
    expect(store.getGlobalSubnetUsage("SN4_TARGON")).toBe(0);

    clock += 86_400;
    expect(store.getGlobalSubnetUsage("SN34_BITMIND")).toBe(0);
  });

  it("persists autoguard groups and enforces 15 escalations per day", () => {
    const initial = store.setAutoguardGroup("chat-1", true, "admin-7");
    expect(initial).toMatchObject({
      chat_id: "chat-1",
      enabled: true,
      enabled_by_user_id: "admin-7",
      scan_count: 0,
    });
    expect(store.getAutoguardGroup("chat-1")?.enabled).toBe(true);

    for (let i = 1; i <= 15; i += 1) {
      expect(store.consumeAutoguardScan("chat-1")).toMatchObject({
        allowed: true,
        scan_count: i,
      });
    }
    expect(store.consumeAutoguardScan("chat-1")).toEqual({
      allowed: false,
      scan_count: 15,
      remaining: 0,
    });

    clock += 86_400;
    expect(store.getAutoguardGroup("chat-1")?.scan_count).toBe(0);
    expect(store.consumeAutoguardScan("chat-1")).toMatchObject({
      allowed: true,
      scan_count: 1,
    });
  });

  it("never escalates for disabled autoguard groups", () => {
    store.setAutoguardGroup("chat-off", false, "admin-7");
    expect(store.consumeAutoguardScan("chat-off").allowed).toBe(false);
    expect(store.consumeAutoguardScan("unknown-chat").allowed).toBe(false);
  });

  it("reports no usage for a disabled group after a date rollover", () => {
    store.setAutoguardGroup("chat-off-2", true, "admin-7");
    store.consumeAutoguardScan("chat-off-2");
    store.setAutoguardGroup("chat-off-2", false, "admin-7");

    clock += 86_400;
    expect(store.consumeAutoguardScan("chat-off-2")).toEqual({
      allowed: false,
      scan_count: 0,
      remaining: 0,
    });
  });

  it("keeps same-day scan counts when toggled", () => {
    store.setAutoguardGroup("chat-2", true, "admin-1");
    store.consumeAutoguardScan("chat-2");
    store.consumeAutoguardScan("chat-2");
    store.setAutoguardGroup("chat-2", false, "admin-2");

    expect(store.getAutoguardGroup("chat-2")).toMatchObject({
      enabled: false,
      scan_count: 2,
      enabled_by_user_id: "admin-2",
    });
  });

  it("applies the no-billing rule for cached, UNVERIFIED and TEE failures", () => {
    expect(shouldConsumeQuota({ cached: true })).toBe(false);
    expect(
      shouldConsumeQuota({ cached: true, verdict_status: "DANGER" })
    ).toBe(false);
    expect(shouldConsumeQuota({ cached: false, verdict_status: "UNVERIFIED" })).toBe(
      false
    );
    expect(
      shouldConsumeQuota({
        cached: false,
        error_code: "PRIVATE_TEE_UNAVAILABLE",
      })
    ).toBe(false);
    expect(shouldConsumeQuota({ cached: false, verdict_status: "SAFE" })).toBe(true);
    expect(shouldConsumeQuota({ cached: false, verdict_status: "DANGER" })).toBe(
      true
    );
  });
});
