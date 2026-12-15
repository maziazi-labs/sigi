import type { AuthTier } from "./auth.js";

export type MeteredSubnetId =
  | "SN34_BITMIND"
  | "SN22_DESEARCH"
  | "SN64_CHUTES"
  | "SN4_TARGON";

export const METERED_SUBNETS: readonly MeteredSubnetId[] = [
  "SN34_BITMIND",
  "SN22_DESEARCH",
  "SN64_CHUTES",
  "SN4_TARGON",
];

export const DEFAULT_DAILY_CAPS: Readonly<Record<MeteredSubnetId, number>> = {
  SN34_BITMIND: 25,
  SN22_DESEARCH: 200,
  SN64_CHUTES: 300,
  SN4_TARGON: 50,
};

const DAILY_CAP_ENV_KEYS: Readonly<Record<MeteredSubnetId, string>> = {
  SN34_BITMIND: "BITMIND_DAILY_CAP",
  SN22_DESEARCH: "DESEARCH_DAILY_CAP",
  SN64_CHUTES: "CHUTES_DAILY_CAP",
  SN4_TARGON: "TARGON_DAILY_CAP",
};

/**
 * Persistence contract for quota accounting. The concrete implementation in
 * `src/db/sqlite.ts` maps these calls onto `rate_limit_hourly`,
 * `quota_ledger`, and `global_subnet_usage` (SPEC 9.3). Unit tests use
 * `InMemoryQuotaStore`.
 */
export interface QuotaStore {
  incrementHourly(bucketKey: string, windowHour: string): number;
  incrementDaily(
    bucketKey: string,
    windowDate: string,
    nowUnix: number
  ): number;
  incrementSubnetUsage(subnetId: MeteredSubnetId, windowDate: string): number;
  getHourly(bucketKey: string, windowHour: string): number;
  getDaily(bucketKey: string, windowDate: string): number;
  getSubnetUsage(subnetId: MeteredSubnetId, windowDate: string): number;
}

export interface TierLimit {
  hourly: number;
  daily: number;
}

export const DEFAULT_TIER_LIMITS: Readonly<Record<AuthTier, TierLimit>> = {
  internal_bot: { hourly: 10, daily: 30 },
  public_demo: { hourly: 10, daily: 30 },
  judge_or_byok: { hourly: 60, daily: 300 },
};

export interface WindowUsage {
  used: number;
  limit: number;
  reset_at_unix: number;
}

export interface QuotaSnapshot {
  bucket_key: string;
  hourly: WindowUsage;
  daily: WindowUsage;
}

export class QuotaExceededError extends Error {
  readonly code = "QUOTA_EXCEEDED";
  readonly status = 429;
  readonly retryAfterSeconds: number;
  readonly scope: "hourly" | "daily";

  constructor(scope: "hourly" | "daily", retryAfterSeconds: number) {
    super(`Personal ${scope} quota exceeded`);
    this.name = "QuotaExceededError";
    this.scope = scope;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class GlobalDailyCapError extends Error {
  readonly code = "GLOBAL_DAILY_CAP_REACHED";
  readonly status = 429;
  readonly retryAfterSeconds: number;
  readonly subnets: readonly MeteredSubnetId[];

  constructor(subnets: readonly MeteredSubnetId[], retryAfterSeconds: number) {
    super(`Global daily cap reached for ${subnets.join(", ")}`);
    this.name = "GlobalDailyCapError";
    this.subnets = subnets;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function utcHourKey(date: Date): string {
  return date.toISOString().slice(0, 13);
}

export function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function secondsUntilNextHour(date: Date): number {
  const elapsed = date.getUTCMinutes() * 60 + date.getUTCSeconds();
  return Math.max(1, 3_600 - elapsed);
}

export function secondsUntilNextUtcMidnight(date: Date): number {
  const elapsed =
    date.getUTCHours() * 3_600 +
    date.getUTCMinutes() * 60 +
    date.getUTCSeconds();
  return Math.max(1, 86_400 - elapsed);
}

/**
 * Raised when a `*_DAILY_CAP` environment variable carries a value that cannot
 * be a daily cap. The Core API refuses to start instead of silently falling
 * back to the default budget, because a dropped limit is invisible to the
 * caller: the API answers `200` and the money is spent anyway.
 */
export class DailyCapConfigError extends Error {
  readonly code = "DAILY_CAP_CONFIG_INVALID";
  readonly envKey: string;

  constructor(envKey: string, rawValue: string, reason: string) {
    super(
      `Invalid ${envKey}="${rawValue}": ${reason}. Use a non-negative integer, ` +
        `or 0 to block every request that needs that subnet.`
    );
    this.name = "DailyCapConfigError";
    this.envKey = envKey;
  }
}

/**
 * Read the global daily caps from the environment.
 *
 * An unset or empty variable keeps the default cap. `0` is honoured and means
 * "this subnet may not spend at all": every request that needs it answers
 * `429 GLOBAL_DAILY_CAP_REACHED` before a single upstream call is made. A
 * negative or non-integer value is a configuration error and throws
 * {@link DailyCapConfigError}, which stops the process at start-up.
 */
export function loadDailyCaps(
  env: NodeJS.ProcessEnv = process.env
): Record<MeteredSubnetId, number> {
  const caps = { ...DEFAULT_DAILY_CAPS };
  for (const subnet of METERED_SUBNETS) {
    const envKey = DAILY_CAP_ENV_KEYS[subnet];
    const raw = env[envKey];
    if (raw === undefined || raw.trim() === "") {
      continue;
    }
    const trimmed = raw.trim();
    if (/^-\d+$/.test(trimmed)) {
      throw new DailyCapConfigError(envKey, raw, "a daily cap cannot be negative");
    }
    if (!/^\d+$/.test(trimmed)) {
      throw new DailyCapConfigError(
        envKey,
        raw,
        "a daily cap must be a non-negative integer"
      );
    }
    caps[subnet] = Number.parseInt(trimmed, 10);
  }
  return caps;
}

interface AuthBucket {
  tier: AuthTier;
  bucketKey: string;
}

export class RateLimiter {
  private readonly store: QuotaStore;
  private readonly limits: Record<AuthTier, TierLimit>;
  private readonly now: () => Date;

  constructor(options: {
    store: QuotaStore;
    limits?: Partial<Record<AuthTier, TierLimit>>;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.limits = {
      internal_bot: { ...DEFAULT_TIER_LIMITS.internal_bot },
      public_demo: { ...DEFAULT_TIER_LIMITS.public_demo },
      judge_or_byok: { ...DEFAULT_TIER_LIMITS.judge_or_byok },
      ...options.limits,
    };
    this.now = options.now ?? (() => new Date());
  }

  /** Atomically consume one request from both windows. Throws when exceeded. */
  consume(bucket: AuthBucket): QuotaSnapshot {
    const now = this.now();
    const hour = utcHourKey(now);
    const day = utcDateKey(now);
    const limits = this.limits[bucket.tier];

    const hourlyUsed = this.store.incrementHourly(bucket.bucketKey, hour);
    if (hourlyUsed > limits.hourly) {
      throw new QuotaExceededError(
        "hourly",
        secondsUntilNextHour(now)
      );
    }

    const dailyUsed = this.store.incrementDaily(
      bucket.bucketKey,
      day,
      Math.floor(now.getTime() / 1000)
    );
    if (dailyUsed > limits.daily) {
      throw new QuotaExceededError(
        "daily",
        secondsUntilNextUtcMidnight(now)
      );
    }

    return {
      bucket_key: bucket.bucketKey,
      hourly: {
        used: hourlyUsed,
        limit: limits.hourly,
        reset_at_unix: Math.floor(now.getTime() / 1000) + secondsUntilNextHour(now),
      },
      daily: {
        used: dailyUsed,
        limit: limits.daily,
        reset_at_unix:
          Math.floor(now.getTime() / 1000) + secondsUntilNextUtcMidnight(now),
      },
    };
  }

  /** Read-only view for `GET /v1/quota`; never increments counters. */
  peek(bucket: AuthBucket): QuotaSnapshot {
    const now = this.now();
    const limits = this.limits[bucket.tier];
    return {
      bucket_key: bucket.bucketKey,
      hourly: {
        used: this.store.getHourly(bucket.bucketKey, utcHourKey(now)),
        limit: limits.hourly,
        reset_at_unix: Math.floor(now.getTime() / 1000) + secondsUntilNextHour(now),
      },
      daily: {
        used: this.store.getDaily(bucket.bucketKey, utcDateKey(now)),
        limit: limits.daily,
        reset_at_unix:
          Math.floor(now.getTime() / 1000) + secondsUntilNextUtcMidnight(now),
      },
    };
  }
}

export interface GlobalCapWindow {
  used: number;
  limit: number;
  remaining: number;
  reset_at_unix: number;
}

export class GlobalSubnetGuard {
  private readonly store: QuotaStore;
  private readonly caps: Record<MeteredSubnetId, number>;
  private readonly now: () => Date;

  constructor(options: {
    store: QuotaStore;
    caps?: Partial<Record<MeteredSubnetId, number>>;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.caps = { ...DEFAULT_DAILY_CAPS, ...options.caps };
    this.now = options.now ?? (() => new Date());
  }

  /** Fail fast before dispatching any request that needs an exhausted subnet. */
  assertAvailable(required: readonly MeteredSubnetId[]): void {
    const now = this.now();
    const day = utcDateKey(now);
    const exhausted = required.filter(
      (subnet) => this.store.getSubnetUsage(subnet, day) >= this.caps[subnet]
    );
    if (exhausted.length > 0) {
      throw new GlobalDailyCapError(
        exhausted,
        secondsUntilNextUtcMidnight(now)
      );
    }
  }

  /** Record actual billable subnet calls after a request completes. */
  recordCalls(subnets: readonly MeteredSubnetId[]): void {
    const day = utcDateKey(this.now());
    for (const subnet of new Set(subnets)) {
      this.store.incrementSubnetUsage(subnet, day);
    }
  }

  snapshot(): Record<MeteredSubnetId, GlobalCapWindow> {
    const now = this.now();
    const day = utcDateKey(now);
    const resetAt =
      Math.floor(now.getTime() / 1000) + secondsUntilNextUtcMidnight(now);
    const result = {} as Record<MeteredSubnetId, GlobalCapWindow>;
    for (const subnet of METERED_SUBNETS) {
      const used = this.store.getSubnetUsage(subnet, day);
      const limit = this.caps[subnet];
      result[subnet] = {
        used,
        limit,
        remaining: Math.max(0, limit - used),
        reset_at_unix: resetAt,
      };
    }
    return result;
  }
}

/** Test/dev implementation; production uses the SQLite-backed store. */
export class InMemoryQuotaStore implements QuotaStore {
  private readonly hourly = new Map<string, number>();
  private readonly daily = new Map<string, number>();
  private readonly subnet = new Map<string, number>();

  incrementHourly(bucketKey: string, windowHour: string): number {
    const key = `${windowHour}|${bucketKey}`;
    const next = (this.hourly.get(key) ?? 0) + 1;
    this.hourly.set(key, next);
    return next;
  }

  incrementDaily(
    bucketKey: string,
    windowDate: string,
    _nowUnix: number
  ): number {
    const key = `${windowDate}|${bucketKey}`;
    const next = (this.daily.get(key) ?? 0) + 1;
    this.daily.set(key, next);
    return next;
  }

  incrementSubnetUsage(
    subnetId: MeteredSubnetId,
    windowDate: string
  ): number {
    const key = `${windowDate}|${subnetId}`;
    const next = (this.subnet.get(key) ?? 0) + 1;
    this.subnet.set(key, next);
    return next;
  }

  getHourly(bucketKey: string, windowHour: string): number {
    return this.hourly.get(`${windowHour}|${bucketKey}`) ?? 0;
  }

  getDaily(bucketKey: string, windowDate: string): number {
    return this.daily.get(`${windowDate}|${bucketKey}`) ?? 0;
  }

  getSubnetUsage(subnetId: MeteredSubnetId, windowDate: string): number {
    return this.subnet.get(`${windowDate}|${subnetId}`) ?? 0;
  }
}
