import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

/**
 * SQLite persistence layer (SPEC 9.3): WAL on a persistent volume, Unix
 * second timestamps, atomic `BEGIN IMMEDIATE` quota increments, and a 24h
 * verification cache with LRU eviction and 15-minute pruning.
 */

export type Language = "id" | "en";

export const DEFAULT_CACHE_TTL_SECONDS = 86_400;
export const DEFAULT_MAX_CACHE_ROWS = 10_000;
export const DEFAULT_PRUNE_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_AUTOGUARD_DAILY_LIMIT = 15;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS verification_cache (
  content_hash TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('id', 'en')),
  verdict_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (content_hash, language)
);
CREATE INDEX IF NOT EXISTS idx_cache_expires ON verification_cache (expires_at);

CREATE TABLE IF NOT EXISTS rate_limit_hourly (
  bucket_key TEXT NOT NULL,
  window_hour TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_key, window_hour)
);

CREATE TABLE IF NOT EXISTS quota_ledger (
  bucket_key TEXT NOT NULL,
  window_date TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  last_request_at INTEGER NOT NULL,
  PRIMARY KEY (bucket_key, window_date)
);

CREATE TABLE IF NOT EXISTS global_subnet_usage (
  subnet_id TEXT NOT NULL,
  window_date TEXT NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subnet_id, window_date)
);

CREATE TABLE IF NOT EXISTS autoguard_groups (
  chat_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  enabled_by_user_id TEXT NOT NULL,
  window_date TEXT NOT NULL,
  scan_count INTEGER NOT NULL DEFAULT 0
);
`;

export interface SqliteStoreOptions {
  /** Defaults to `SQLITE_PATH` or `/data/sigi.db` on the mounted volume. */
  path?: string;
  cacheTtlSeconds?: number;
  maxCacheRows?: number;
  pruneIntervalMs?: number;
  autoguardDailyLimit?: number;
  /** Injectable Unix-seconds clock for deterministic tests. */
  now?: () => number;
}

export interface CachedVerdict<T = unknown> {
  content_hash: string;
  language: Language;
  verdict: T;
  created_at: number;
  last_accessed_at: number;
  expires_at: number;
}

export interface AutoguardGroupState {
  chat_id: string;
  enabled: boolean;
  enabled_by_user_id: string;
  window_date: string;
  scan_count: number;
}

export interface AutoguardScanResult {
  allowed: boolean;
  scan_count: number;
  remaining: number;
}

interface CacheRow {
  content_hash: string;
  language: Language;
  verdict_json: string;
  created_at: number;
  last_accessed_at: number;
  expires_at: number;
}

interface CountRow {
  count: number;
}

interface AutoguardRow {
  chat_id: string;
  enabled: number;
  enabled_by_user_id: string;
  window_date: string;
  scan_count: number;
}

export function utcHourWindow(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 13);
}

export function utcDateWindow(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

export class SqliteStore {
  readonly db: Database.Database;

  private readonly now: () => number;
  private readonly cacheTtlSeconds: number;
  private readonly maxCacheRows: number;
  private readonly autoguardDailyLimit: number;
  private readonly pruneTimer: NodeJS.Timeout;

  constructor(options: SqliteStoreOptions = {}) {
    const path = options.path ?? process.env.SQLITE_PATH ?? "/data/sigi.db";
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }

    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.cacheTtlSeconds = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
    this.maxCacheRows = options.maxCacheRows ?? DEFAULT_MAX_CACHE_ROWS;
    this.autoguardDailyLimit =
      options.autoguardDailyLimit ?? DEFAULT_AUTOGUARD_DAILY_LIMIT;

    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(SCHEMA_SQL);

    this.pruneTimer = setInterval(
      () => this.safePrune(),
      options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS
    );
    this.pruneTimer.unref();
  }

  /**
   * Background pruning must never crash the process: a transient SQLITE_BUSY
   * or a closed connection is swallowed and retried on the next tick.
   */
  private safePrune(): void {
    if (!this.db.open) return;
    try {
      this.pruneCache();
    } catch {
      // Next tick retries; pruning is best-effort housekeeping.
    }
  }

  close(): void {
    clearInterval(this.pruneTimer);
    if (this.db.open) {
      this.db.close();
    }
  }

  ping(): boolean {
    try {
      this.db.prepare("SELECT 1 AS ok").get();
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- cache

  getCachedVerdict<T = unknown>(
    contentHash: string,
    language: Language
  ): CachedVerdict<T> | null {
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT content_hash, language, verdict_json, created_at, last_accessed_at, expires_at
           FROM verification_cache
          WHERE content_hash = ? AND language = ?`
      )
      .get(contentHash, language) as CacheRow | undefined;

    if (!row) return null;

    if (row.expires_at <= now) {
      this.db
        .prepare(
          "DELETE FROM verification_cache WHERE content_hash = ? AND language = ?"
        )
        .run(contentHash, language);
      return null;
    }

    let verdict: T;
    try {
      verdict = JSON.parse(row.verdict_json) as T;
    } catch {
      this.db
        .prepare(
          "DELETE FROM verification_cache WHERE content_hash = ? AND language = ?"
        )
        .run(contentHash, language);
      return null;
    }

    this.db
      .prepare(
        `UPDATE verification_cache
            SET last_accessed_at = ?
          WHERE content_hash = ? AND language = ?`
      )
      .run(now, contentHash, language);

    return {
      content_hash: row.content_hash,
      language: row.language,
      verdict,
      created_at: row.created_at,
      last_accessed_at: now,
      expires_at: row.expires_at,
    };
  }

  setCachedVerdict<T>(
    contentHash: string,
    language: Language,
    verdict: T
  ): void {
    const now = this.now();
    const expiresAt = now + this.cacheTtlSeconds;
    const verdictJson = JSON.stringify(verdict);

    this.immediate(() => {
      this.db
        .prepare(
          `INSERT INTO verification_cache
             (content_hash, language, verdict_json, created_at, last_accessed_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(content_hash, language) DO UPDATE SET
             verdict_json = excluded.verdict_json,
             created_at = excluded.created_at,
             last_accessed_at = excluded.last_accessed_at,
             expires_at = excluded.expires_at`
        )
        .run(contentHash, language, verdictJson, now, now, expiresAt);
      this.enforceCacheLimit();
    });
  }

  /** Deletes expired rows and evicts least-recently-used rows past the cap. */
  pruneCache(): void {
    const now = this.now();
    this.immediate(() => {
      this.db
        .prepare("DELETE FROM verification_cache WHERE expires_at <= ?")
        .run(now);
      this.enforceCacheLimit();
    });
  }

  private enforceCacheLimit(): void {
    const { count } = this.db
      .prepare("SELECT COUNT(*) AS count FROM verification_cache")
      .get() as CountRow;

    const overflow = count - this.maxCacheRows;
    if (overflow <= 0) return;

    this.db
      .prepare(
        `DELETE FROM verification_cache
          WHERE rowid IN (
            SELECT rowid FROM verification_cache
             ORDER BY last_accessed_at ASC, created_at ASC, content_hash ASC
             LIMIT ?
          )`
      )
      .run(overflow);
  }

  // ---------------------------------------------------------- rate limits

  incrementHourlyRateLimit(bucketKey: string): number {
    const windowHour = utcHourWindow(this.now());
    const row = this.immediate(
      () =>
        this.db
          .prepare(
            `INSERT INTO rate_limit_hourly (bucket_key, window_hour, request_count)
             VALUES (?, ?, 1)
             ON CONFLICT(bucket_key, window_hour) DO UPDATE SET
               request_count = request_count + 1
             RETURNING request_count`
          )
          .get(bucketKey, windowHour) as { request_count: number }
    );
    return row.request_count;
  }

  getHourlyRateLimit(bucketKey: string): number {
    const windowHour = utcHourWindow(this.now());
    const row = this.db
      .prepare(
        `SELECT request_count FROM rate_limit_hourly
          WHERE bucket_key = ? AND window_hour = ?`
      )
      .get(bucketKey, windowHour) as { request_count: number } | undefined;
    return row?.request_count ?? 0;
  }

  // --------------------------------------------------------------- quotas

  incrementDailyQuota(bucketKey: string): number {
    const now = this.now();
    const windowDate = utcDateWindow(now);
    const row = this.immediate(
      () =>
        this.db
          .prepare(
            `INSERT INTO quota_ledger (bucket_key, window_date, request_count, last_request_at)
             VALUES (?, ?, 1, ?)
             ON CONFLICT(bucket_key, window_date) DO UPDATE SET
               request_count = request_count + 1,
               last_request_at = excluded.last_request_at
             RETURNING request_count`
          )
          .get(bucketKey, windowDate, now) as { request_count: number }
    );
    return row.request_count;
  }

  getDailyQuota(bucketKey: string): number {
    const windowDate = utcDateWindow(this.now());
    const row = this.db
      .prepare(
        `SELECT request_count FROM quota_ledger
          WHERE bucket_key = ? AND window_date = ?`
      )
      .get(bucketKey, windowDate) as { request_count: number } | undefined;
    return row?.request_count ?? 0;
  }

  // ------------------------------------------------------ global subnet caps

  incrementGlobalSubnetUsage(subnetId: string): number {
    const windowDate = utcDateWindow(this.now());
    const row = this.immediate(
      () =>
        this.db
          .prepare(
            `INSERT INTO global_subnet_usage (subnet_id, window_date, call_count)
             VALUES (?, ?, 1)
             ON CONFLICT(subnet_id, window_date) DO UPDATE SET
               call_count = call_count + 1
             RETURNING call_count`
          )
          .get(subnetId, windowDate) as { call_count: number }
    );
    return row.call_count;
  }

  getGlobalSubnetUsage(subnetId: string): number {
    const windowDate = utcDateWindow(this.now());
    const row = this.db
      .prepare(
        `SELECT call_count FROM global_subnet_usage
          WHERE subnet_id = ? AND window_date = ?`
      )
      .get(subnetId, windowDate) as { call_count: number } | undefined;
    return row?.call_count ?? 0;
  }

  // ------------------------------------------------------------ autoguard

  setAutoguardGroup(
    chatId: string,
    enabled: boolean,
    enabledByUserId: string
  ): AutoguardGroupState {
    const now = this.now();
    const windowDate = utcDateWindow(now);
    const row = this.immediate(
      () =>
        this.db
          .prepare(
            `INSERT INTO autoguard_groups
               (chat_id, enabled, enabled_by_user_id, window_date, scan_count)
             VALUES (?, ?, ?, ?, 0)
             ON CONFLICT(chat_id) DO UPDATE SET
               enabled = excluded.enabled,
               enabled_by_user_id = excluded.enabled_by_user_id,
               window_date = excluded.window_date,
               scan_count = CASE
                 WHEN autoguard_groups.window_date = excluded.window_date
                 THEN autoguard_groups.scan_count
                 ELSE 0
               END
             RETURNING chat_id, enabled, enabled_by_user_id, window_date, scan_count`
          )
          .get(chatId, enabled ? 1 : 0, enabledByUserId, windowDate) as AutoguardRow
    );
    return this.toAutoguardState(row);
  }

  getAutoguardGroup(chatId: string): AutoguardGroupState | null {
    const windowDate = utcDateWindow(this.now());
    const row = this.db
      .prepare("SELECT * FROM autoguard_groups WHERE chat_id = ?")
      .get(chatId) as AutoguardRow | undefined;
    if (!row) return null;

    if (row.window_date !== windowDate) {
      this.db
        .prepare(
          `UPDATE autoguard_groups
              SET window_date = ?, scan_count = 0
            WHERE chat_id = ?`
        )
        .run(windowDate, chatId);
      row.window_date = windowDate;
      row.scan_count = 0;
    }

    return this.toAutoguardState(row);
  }

  /** Current UTC date window (YYYY-MM-DD) used by the Auto-Guard counters. */
  currentWindowDate(): string {
    return utcDateWindow(this.now());
  }

  /** Atomic per-group escalation counter, capped at 15/day by default. */
  consumeAutoguardScan(chatId: string): AutoguardScanResult {
    const windowDate = utcDateWindow(this.now());
    return this.immediate(() => {
      const row = this.db
        .prepare("SELECT * FROM autoguard_groups WHERE chat_id = ?")
        .get(chatId) as AutoguardRow | undefined;

      if (!row || row.enabled !== 1) {
        // A group disabled before a UTC date rollover reports no usage for the
        // current day, matching getAutoguardGroup.
        const scanCount =
          row && row.window_date === windowDate ? row.scan_count : 0;
        return {
          allowed: false,
          scan_count: scanCount,
          remaining: 0,
        };
      }

      const scanCount = row.window_date === windowDate ? row.scan_count : 0;
      if (scanCount >= this.autoguardDailyLimit) {
        return { allowed: false, scan_count: scanCount, remaining: 0 };
      }

      const nextCount = scanCount + 1;
      this.db
        .prepare(
          `UPDATE autoguard_groups
              SET window_date = ?, scan_count = ?
            WHERE chat_id = ?`
        )
        .run(windowDate, nextCount, chatId);

      return {
        allowed: true,
        scan_count: nextCount,
        remaining: this.autoguardDailyLimit - nextCount,
      };
    });
  }

  private toAutoguardState(row: AutoguardRow): AutoguardGroupState {
    return {
      chat_id: row.chat_id,
      enabled: row.enabled === 1,
      enabled_by_user_id: row.enabled_by_user_id,
      window_date: row.window_date,
      scan_count: row.scan_count,
    };
  }

  private immediate<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }
}

export interface BillingDecisionInput {
  cached: boolean;
  verdict_status?: "SAFE" | "SUSPICIOUS" | "DANGER" | "UNVERIFIED";
  error_code?: string | null;
}

/**
 * Billing rule (SPEC 9.3): cached responses, UNVERIFIED verdicts, and
 * PRIVATE_TEE_UNAVAILABLE failures never decrement personal or global quota.
 */
export function shouldConsumeQuota(input: BillingDecisionInput): boolean {
  if (input.cached) return false;
  if (input.verdict_status === "UNVERIFIED") return false;
  if (input.error_code === "PRIVATE_TEE_UNAVAILABLE") return false;
  return true;
}
