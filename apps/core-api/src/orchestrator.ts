/**
 * Core API orchestrator (SPEC 3.1).
 *
 * Jalur A (standard) wires the full DAG:
 *   auth/rate limit -> SSRF-guarded media fetch -> canonical SHA-256 ->
 *   SQLite cache lookup -> in-flight singleflight -> global deadline ->
 *   parallel subnet execution -> deterministic consensus -> VerdictCard.
 *
 * Jalur B (private_mode_tee) is a single-hop, fail-closed path: it bypasses
 * the cache and the singleflight map and only ever talks to Targon (SN4).
 */

import type {
  SubnetId,
  SubnetSignal,
  VerdictCard,
} from "@sigi/shared-types";
import { VerdictCardSchema } from "@sigi/shared-types";

import {
  canonicalImage,
  canonicalText,
  canonicalUrl,
  resolveImageSource,
} from "./canonicalize.js";
import { computeConsensus } from "./consensus.js";
import type { SqliteStore } from "./db/sqlite.js";
import { shouldConsumeQuota } from "./db/sqlite.js";
import type { BitmindConfig } from "./subnets/bitmind.js";
import { detectImage } from "./subnets/bitmind.js";
import type { ChutesConfig } from "./subnets/chutes.js";
import { evaluateEvidence } from "./subnets/chutes.js";
import type { DesearchConfig } from "./subnets/desearch.js";
import { fetchEvidence } from "./subnets/desearch.js";
import type { TrishoolConfig } from "./subnets/trishool.js";
import { guardText } from "./subnets/trishool.js";
import type { TargonConfig } from "./subnets/targon.js";
import {
  PrivateTeeUnavailableError,
  verifyPrivate,
} from "./subnets/targon.js";
import type { AuthContext } from "./security/auth.js";
import { CircuitBreakerRegistry } from "./security/circuitBreaker.js";
import type { MeteredSubnetId, QuotaStore } from "./security/rateLimit.js";
import {
  GlobalSubnetGuard,
  QuotaExceededError,
  RateLimiter,
  loadDailyCaps,
  secondsUntilNextHour,
  secondsUntilNextUtcMidnight,
} from "./security/rateLimit.js";
import type { ImageMimeType } from "./security/ssrf.js";
import {
  MAX_MEDIA_BYTES,
  MediaTooLargeError,
  UnsupportedMediaTypeError,
  assertImageMagicBytes,
  fetchImageSafely,
} from "./security/ssrf.js";
import { Singleflight, singleflightKey } from "./singleflight.js";

export type Language = "id" | "en";

/** Global request deadline (SPEC 3.1). */
export const TEXT_DEADLINE_MS = 12_000;
export const IMAGE_DEADLINE_MS = 16_000;
export const TEE_DEADLINE_MS = 12_000;

/** `media_base64` payloads are capped at 4 MB of decoded bytes (SPEC 3.4). */
export const MAX_BASE64_BYTES = 4 * 1024 * 1024;

/** Raised when a request asks for the private TEE path in an unsupported way. */
export class PrivateTeeTextOnlyError extends Error {
  readonly code = "PRIVATE_TEE_TEXT_ONLY" as const;
  readonly status = 422 as const;

  constructor(message = "Private Mode TEE only supports text payloads") {
    super(message);
    this.name = "PrivateTeeTextOnlyError";
  }
}

export interface AdapterConfigs {
  bitmind: BitmindConfig;
  desearch: DesearchConfig;
  chutes: ChutesConfig;
  trishool: TrishoolConfig;
  targon: TargonConfig;
}

export interface OrchestratorOptions {
  store: SqliteStore;
  adapters: AdapterConfigs;
  breakers?: CircuitBreakerRegistry;
  rateLimiter?: RateLimiter;
  globalGuard?: GlobalSubnetGuard;
  singleflight?: Singleflight<VerdictCard>;
  /** Shared clock; the SQLite store must use the same one. */
  now?: () => Date;
}

export interface PreparedContent {
  contentHash: string;
  /** Text handed to the scam guard and the evidence builder. */
  text: string;
  /** Base64 image bytes for BitMind; absent for text/url requests. */
  imageBase64?: string;
  hasCompanionTextOrUrl: boolean;
}

interface EvidenceOutcome {
  sn22: SubnetSignal;
  sn64: SubnetSignal;
  sources: VerdictCard["sources"];
  headline: string | null;
  reasons: string[] | null;
}

const UNVERIFIED_REASON: Record<Language, string> = {
  id: "Subnet verifikasi primer tidak tersedia sementara sehingga klaim/media tidak dapat dipastikan aman.",
  en: "The primary verification subnet is temporarily unavailable, so the claim/media cannot be confirmed as safe.",
};

/**
 * Deterministic fallback copy. `chutes.ts` keeps its own copy private, so the
 * orchestrator mirrors it for the path where Chutes never runs (no evidence).
 */
const FALLBACK_COPY: Record<
  Language,
  { headline: string; reasons: [string, string, string] }
> = {
  id: {
    headline: "Belum dapat diverifikasi otomatis",
    reasons: [
      "Evaluator bukti tidak tersedia pada waktu ini.",
      "Sumber eksternal belum dapat diperiksa.",
      "Periksa sumber primer secara manual sebelum menyebarkan.",
    ],
  },
  en: {
    headline: "Unable to verify automatically",
    reasons: [
      "The evidence evaluator is unavailable right now.",
      "External sources could not be checked.",
      "Verify the primary source manually before sharing.",
    ],
  },
};

function skippedSignal(subnet: SubnetId, summary = "not applicable"): SubnetSignal {
  return {
    subnet,
    status: "skipped",
    risk_score: null,
    latency_ms: 0,
    cost_usd: 0,
    summary,
  };
}

function circuitOpenSignal(subnet: SubnetId): SubnetSignal {
  return {
    subnet,
    status: "circuit_open",
    risk_score: null,
    latency_ms: 0,
    cost_usd: 0,
    summary: `${subnet} circuit open`,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/**
 * Bridges the SQLite store onto the `QuotaStore` contract of the security
 * layer. The store derives the window keys from its own clock, so both sides
 * must share the same `now` function.
 */
export class SqliteQuotaStore implements QuotaStore {
  private readonly store: SqliteStore;
  private dailyBillingEnabled = true;

  constructor(store: SqliteStore) {
    this.store = store;
  }

  /**
   * The personal daily quota is only charged for billable outcomes
   * (SPEC 9.3): cached answers, UNVERIFIED verdicts and TEE failures do not
   * decrement it. The hourly rate limit always counts every request.
   */
  setDailyBillingEnabled(enabled: boolean): void {
    this.dailyBillingEnabled = enabled;
  }

  incrementHourly(bucketKey: string): number {
    return this.store.incrementHourlyRateLimit(bucketKey);
  }

  incrementDaily(bucketKey: string): number {
    if (!this.dailyBillingEnabled) {
      return this.store.getDailyQuota(bucketKey);
    }
    return this.store.incrementDailyQuota(bucketKey);
  }

  incrementSubnetUsage(subnetId: MeteredSubnetId): number {
    return this.store.incrementGlobalSubnetUsage(subnetId);
  }

  getHourly(bucketKey: string): number {
    return this.store.getHourlyRateLimit(bucketKey);
  }

  getDaily(bucketKey: string): number {
    return this.store.getDailyQuota(bucketKey);
  }

  getSubnetUsage(subnetId: MeteredSubnetId): number {
    return this.store.getGlobalSubnetUsage(subnetId);
  }
}

export class Orchestrator {
  readonly store: SqliteStore;
  readonly quotaStore: SqliteQuotaStore;
  readonly rateLimiter: RateLimiter;
  readonly globalGuard: GlobalSubnetGuard;
  readonly breakers: CircuitBreakerRegistry;
  readonly singleflight: Singleflight<VerdictCard>;

  private readonly adapters: AdapterConfigs;
  private readonly now: () => Date;

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.adapters = options.adapters;
    this.now = options.now ?? (() => new Date());
    this.breakers = options.breakers ?? new CircuitBreakerRegistry();
    this.quotaStore = new SqliteQuotaStore(this.store);
    this.rateLimiter =
      options.rateLimiter ??
      new RateLimiter({ store: this.quotaStore, now: this.now });
    this.globalGuard =
      options.globalGuard ??
      new GlobalSubnetGuard({
        store: this.quotaStore,
        caps: loadDailyCaps(),
        now: this.now,
      });
    this.singleflight =
      options.singleflight ?? new Singleflight<VerdictCard>();
  }

  /** Entry point for both paths (SPEC 3.1). */
  async verify(
    request: VerifyRequestLike,
    auth: AuthContext
  ): Promise<VerdictCard> {
    if (request.options.private_mode_tee) {
      return this.verifyPrivateMode(request, auth);
    }
    return this.verifyStandard(request, auth);
  }

  // ------------------------------------------------------------- Jalur A

  private async verifyStandard(
    request: VerifyRequestLike,
    auth: AuthContext
  ): Promise<VerdictCard> {
    const language = request.options.language;
    this.assertQuotaAvailable(auth);

    const prepared = await this.prepareContent(request);

    const cached = this.store.getCachedVerdict<VerdictCard>(
      prepared.contentHash,
      language
    );
    if (cached) {
      this.charge(auth, false);
      return {
        ...cached.verdict,
        request_id: request.request_id,
        cached: true,
      };
    }

    const key = singleflightKey(prepared.contentHash, language);
    const { value, coalesced } = await this.singleflight.run(
      key,
      async () => {
        const card = await this.executeStandard(request, prepared, language);
        // An UNVERIFIED verdict means the primary subnet was unavailable, so
        // it must not be cached for 24 hours (SPEC 9.3 billing rule).
        if (card.verdict.status !== "UNVERIFIED") {
          this.store.setCachedVerdict(prepared.contentHash, language, card);
        }
        return card;
      }
    );

    if (coalesced) {
      // Followers waited for the leader: no second subnet call, and the
      // request is billed like a cache hit (SPEC 3.3).
      this.charge(auth, false);
      return { ...value, request_id: request.request_id, cached: true };
    }

    this.charge(
      auth,
      shouldConsumeQuota({
        cached: false,
        verdict_status: value.verdict.status,
      })
    );
    return value;
  }

  private async executeStandard(
    request: VerifyRequestLike,
    prepared: PreparedContent,
    language: Language
  ): Promise<VerdictCard> {
    const deadlineMs =
      request.content_type === "image" ? IMAGE_DEADLINE_MS : TEXT_DEADLINE_MS;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("global deadline exceeded")),
      deadlineMs
    );
    const deadlineAt = Date.now() + deadlineMs;
    const startedAt = Date.now();

    try {
      const required: MeteredSubnetId[] =
        request.content_type === "image"
          ? ["SN34_BITMIND", "SN22_DESEARCH", "SN64_CHUTES"]
          : ["SN22_DESEARCH", "SN64_CHUTES"];
      this.globalGuard.assertAvailable(required);

      const sn34Promise =
        request.content_type === "image" && prepared.imageBase64
          ? this.runBitMind(prepared.imageBase64, controller.signal)
          : Promise.resolve(
              skippedSignal("SN34_BITMIND", "image forensics not applicable")
            );

      const evidencePromise = this.runEvidenceChain(
        request,
        prepared,
        language,
        controller.signal,
        deadlineAt
      );

      const sn23Promise = prepared.text
        ? this.runTrishool(prepared.text, controller.signal)
        : Promise.resolve(
            skippedSignal("SN23_TRISHOOL", "no text to inspect")
          );

      const [sn34, evidence, sn23] = await Promise.all([
        sn34Promise,
        evidencePromise,
        sn23Promise,
      ]);

      const signals: SubnetSignal[] = [
        sn34,
        evidence.sn22,
        sn23,
        skippedSignal("SN4_TARGON", "private mode only"),
        evidence.sn64,
      ];

      const consensus = computeConsensus({
        contentType: request.content_type,
        hasCompanionTextOrUrl: prepared.hasCompanionTextOrUrl,
        signals,
      });

      const status = consensus.status;
      const isUnverified = status === "UNVERIFIED";
      const fallback = FALLBACK_COPY[language];

      const card: VerdictCard = {
        schema_version: "2.1.0",
        request_id: request.request_id,
        content_hash: prepared.contentHash,
        cached: false,
        private_mode_used: false,
        verdict: {
          status,
          trust_score: consensus.trustScore,
          confidence: consensus.confidence,
          overrides_triggered: consensus.overridesTriggered,
          headline: isUnverified
            ? fallback.headline
            : (evidence.headline ?? fallback.headline),
          reasons: isUnverified
            ? [UNVERIFIED_REASON[language]]
            : (evidence.reasons ?? [...fallback.reasons]),
        },
        sources: evidence.sources,
        signals,
        telemetry: {
          total_latency_ms: Math.max(0, Date.now() - startedAt),
          estimated_cost_usd: Number(
            signals
              .reduce((sum, signal) => sum + signal.cost_usd, 0)
              .toFixed(8)
          ),
        },
      };

      // SPEC 9.3: a response that is `cached`, `UNVERIFIED` or
      // `PRIVATE_TEE_UNAVAILABLE` must not decrement the personal quota
      // *nor* `global_subnet_usage`. A billable response counts every
      // metered subnet it really called, including a timed-out one.
      const billable = shouldConsumeQuota({
        cached: false,
        verdict_status: status,
      });
      if (billable) {
        this.globalGuard.recordCalls(
          signals
            .filter(
              (signal) => signal.status === "ok" || signal.status === "timeout"
            )
            .map((signal) => signal.subnet)
            .filter((subnet): subnet is MeteredSubnetId =>
              subnet !== "SN23_TRISHOOL"
            )
        );
      }

      return finalizeCard(card, language);
    } finally {
      clearTimeout(timer);
    }
  }

  private async runBitMind(
    imageBase64: string,
    signal: AbortSignal
  ): Promise<SubnetSignal> {
    if (!this.breakers.acquire("SN34_BITMIND")) {
      return circuitOpenSignal("SN34_BITMIND");
    }
    try {
      const result = await detectImage(imageBase64, {
        ...this.adapters.bitmind,
        deadlineSignal: signal,
      });
      this.breakers.recordSuccess("SN34_BITMIND");
      return result.signal;
    } catch (error) {
      this.breakers.recordTimeout("SN34_BITMIND");
      return {
        subnet: "SN34_BITMIND",
        status: "timeout",
        risk_score: null,
        latency_ms: 0,
        cost_usd: 0,
        summary: `BitMind unavailable: ${errorMessage(error)}`,
      };
    }
  }

  private async runTrishool(
    text: string,
    signal: AbortSignal
  ): Promise<SubnetSignal> {
    if (!this.breakers.acquire("SN23_TRISHOOL")) {
      return circuitOpenSignal("SN23_TRISHOOL");
    }
    try {
      const result = await guardText(text, {
        ...this.adapters.trishool,
        deadlineSignal: signal,
      });
      this.breakers.recordSuccess("SN23_TRISHOOL");
      return result.signal;
    } catch (error) {
      this.breakers.recordTimeout("SN23_TRISHOOL");
      return {
        subnet: "SN23_TRISHOOL",
        status: "timeout",
        risk_score: null,
        latency_ms: 0,
        cost_usd: 0,
        summary: `Trishool unavailable: ${errorMessage(error)}`,
      };
    }
  }

  /**
   * Branch 2 of the DAG: Desearch runs first and Chutes evaluates its
   * evidence immediately afterwards, while BitMind runs in parallel.
   */
  private async runEvidenceChain(
    request: VerifyRequestLike,
    prepared: PreparedContent,
    language: Language,
    signal: AbortSignal,
    deadlineAt: number
  ): Promise<EvidenceOutcome> {
    let sn22: SubnetSignal;
    let sources: VerdictCard["sources"] = [];

    if (!this.breakers.acquire("SN22_DESEARCH")) {
      sn22 = circuitOpenSignal("SN22_DESEARCH");
    } else {
      try {
        const input =
          request.content_type === "url"
            ? ({ kind: "url", url: request.payload.url } as const)
            : ({ kind: "text", query: prepared.text } as const);
        const result = await fetchEvidence(input, {
          ...this.adapters.desearch,
          deadlineSignal: signal,
        });
        sn22 = result.signal;
        sources = mapSources(result.sources);
        if (sn22.status === "ok") {
          this.breakers.recordSuccess("SN22_DESEARCH");
        } else {
          this.breakers.recordTimeout("SN22_DESEARCH");
        }
      } catch (error) {
        this.breakers.recordTimeout("SN22_DESEARCH");
        sn22 = {
          subnet: "SN22_DESEARCH",
          status: "timeout",
          risk_score: null,
          latency_ms: 0,
          cost_usd: 0,
          summary: `Desearch unavailable: ${errorMessage(error)}`,
        };
      }
    }

    let sn64: SubnetSignal = skippedSignal(
      "SN64_CHUTES",
      "no evidence to evaluate"
    );
    let headline: string | null = null;
    let reasons: string[] | null = null;
    let evidenceRisk: number | null = null;

    if (sn22.status === "ok") {
      if (!this.breakers.acquire("SN64_CHUTES")) {
        sn64 = circuitOpenSignal("SN64_CHUTES");
      } else {
        try {
          const remainingMs = Math.max(0, deadlineAt - Date.now());
          const result = await evaluateEvidence(
            {
              evidence: buildEvidence(prepared.text, sources),
              language,
            },
            {
              ...this.adapters.chutes,
              deadlineSignal: signal,
              remainingMs,
            }
          );
          sn64 = result.signal;
          headline = result.headline;
          reasons = result.reasons;
          evidenceRisk = result.evidenceRisk;
          if (sn64.status === "ok") {
            this.breakers.recordSuccess("SN64_CHUTES");
          } else {
            this.breakers.recordFailure("SN64_CHUTES", "server_error");
          }
        } catch (error) {
          this.breakers.recordFailure("SN64_CHUTES", "server_error");
          sn64 = {
            subnet: "SN64_CHUTES",
            status: "fallback",
            risk_score: null,
            latency_ms: 0,
            cost_usd: 0,
            summary: `Chutes unavailable: ${errorMessage(error)}`,
          };
        }
      }
    }

    // r_SN22 only exists when Desearch *and* Chutes both succeeded.
    const sn22WithRisk =
      evidenceRisk !== null && sn22.status === "ok" && sn64.status === "ok"
        ? { ...sn22, risk_score: evidenceRisk }
        : sn22;

    return { sn22: sn22WithRisk, sn64, sources, headline, reasons };
  }

  // ------------------------------------------------------------- Jalur B

  private async verifyPrivateMode(
    request: VerifyRequestLike,
    auth: AuthContext
  ): Promise<VerdictCard> {
    if (request.content_type !== "text") {
      throw new PrivateTeeTextOnlyError();
    }

    this.assertQuotaAvailable(auth);
    this.globalGuard.assertAvailable(["SN4_TARGON"]);

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("private mode deadline exceeded")),
      TEE_DEADLINE_MS
    );

    try {
      if (!this.breakers.acquire("SN4_TARGON")) {
        this.charge(auth, false);
        throw new PrivateTeeUnavailableError("Targon circuit open");
      }

      try {
        const result = await verifyPrivate(
          {
            requestId: request.request_id,
            text: request.payload.text,
            language: request.options.language,
          },
          { ...this.adapters.targon, deadlineSignal: controller.signal }
        );
        this.breakers.recordSuccess("SN4_TARGON");
        const billable = shouldConsumeQuota({
          cached: false,
          verdict_status: result.verdictCard.verdict.status,
        });
        // SPEC 9.3: an UNVERIFIED private verdict must not decrement
        // `global_subnet_usage` either.
        if (billable) {
          this.globalGuard.recordCalls(["SN4_TARGON"]);
        }
        this.charge(auth, billable);
        return result.verdictCard;
      } catch (error) {
        this.breakers.recordFailure("SN4_TARGON", "timeout");
        this.charge(
          auth,
          shouldConsumeQuota({
            cached: false,
            error_code: "PRIVATE_TEE_UNAVAILABLE",
          })
        );
        throw error instanceof PrivateTeeUnavailableError
          ? error
          : new PrivateTeeUnavailableError(errorMessage(error));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------- helpers

  private async prepareContent(
    request: VerifyRequestLike
  ): Promise<PreparedContent> {
    if (request.content_type === "text") {
      const text = request.payload.text;
      return {
        contentHash: canonicalText(text),
        text,
        hasCompanionTextOrUrl: false,
      };
    }

    if (request.content_type === "url") {
      const { url, text } = request.payload;
      return {
        contentHash: canonicalUrl(url, text ?? ""),
        text: text ?? url,
        hasCompanionTextOrUrl: true,
      };
    }

    const source = resolveImageSource(request.payload);
    if (!source) {
      throw new UnsupportedMediaTypeError(
        "Either media_url or media_base64 is required"
      );
    }

    let bytes: Buffer;
    if (source.kind === "base64") {
      bytes = source.bytes;
      if (bytes.length > MAX_BASE64_BYTES) {
        throw new MediaTooLargeError(MAX_BASE64_BYTES);
      }
      // The real type always comes from the magic bytes; the declared
      // `mime_type` is client metadata and is never trusted.
      assertImageMagicBytes(bytes);
    } else {
      const fetched = await fetchImageSafely(source.url, {
        maxBytes: MAX_MEDIA_BYTES,
      });
      bytes = fetched.bytes;
    }

    const caption = request.payload.text ?? "";
    // A caption is the primary text, but a companion URL is still scannable
    // text for the scam guard, so it is used when no caption is present.
    const companion = caption || request.payload.url || "";
    return {
      contentHash: canonicalImage(bytes, caption),
      text: companion,
      imageBase64: bytes.toString("base64"),
      hasCompanionTextOrUrl: Boolean(companion),
    };
  }

  /** Rejects over-quota requests before any paid subnet call happens. */
  private assertQuotaAvailable(auth: AuthContext): void {
    const snapshot = this.rateLimiter.peek({
      tier: auth.tier,
      bucketKey: auth.bucketKey,
    });
    const now = this.now();
    if (snapshot.hourly.used >= snapshot.hourly.limit) {
      throw new QuotaExceededError("hourly", secondsUntilNextHour(now));
    }
    if (snapshot.daily.used >= snapshot.daily.limit) {
      throw new QuotaExceededError("daily", secondsUntilNextUtcMidnight(now));
    }
  }

  /**
   * Charges the request. The hourly rate limit always counts; the personal
   * daily quota is only charged for billable outcomes.
   */
  private charge(auth: AuthContext, billable: boolean): void {
    this.quotaStore.setDailyBillingEnabled(billable);
    try {
      this.rateLimiter.consume({
        tier: auth.tier,
        bucketKey: auth.bucketKey,
      });
    } finally {
      this.quotaStore.setDailyBillingEnabled(true);
    }
  }
}

/** Minimal structural view of `VerifyRequest` used by the orchestrator. */
export type VerifyRequestLike =
  | {
      request_id: string;
      content_type: "text";
      payload: { text: string };
      options: VerifyOptions;
    }
  | {
      request_id: string;
      content_type: "url";
      payload: { url: string; text?: string };
      options: VerifyOptions;
    }
  | {
      request_id: string;
      content_type: "image";
      payload: {
        media_url?: string;
        media_base64?: string;
        mime_type?: ImageMimeType;
        text?: string;
        url?: string;
      };
      options: VerifyOptions;
    };

export interface VerifyOptions {
  private_mode_tee: boolean;
  language: Language;
}

function buildEvidence(text: string, sources: VerdictCard["sources"]): string {
  const lines = [`Claim: ${text}`];
  for (const source of sources) {
    lines.push(`- ${source.title} (${source.url}) ${source.snippet ?? ""}`);
  }
  return lines.join("\n");
}

function mapSources(
  sources: Array<{
    title: string;
    url: string;
    platform: "x" | "web";
    snippet?: string;
    published_at?: string;
  }>
): VerdictCard["sources"] {
  const mapped: VerdictCard["sources"] = [];
  for (const source of sources) {
    if (!isHttpUrl(source.url)) continue;
    const entry: VerdictCard["sources"][number] = {
      title: source.title.slice(0, 200),
      url: source.url,
      platform: source.platform === "x" ? "x" : "web",
    };
    if (source.snippet) {
      entry.snippet = source.snippet.slice(0, 400);
    }
    if (source.published_at && ISO_DATETIME.test(source.published_at)) {
      entry.published_at = source.published_at;
    }
    mapped.push(entry);
  }
  return mapped;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** `VerdictCardSchema` only accepts ISO-8601 timestamps with an offset. */
const ISO_DATETIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Guards the published response contract. A card that violates
 * `VerdictCardSchema` is replaced by a deterministic UNVERIFIED card so the
 * endpoint never emits a schema-breaking body.
 */
function finalizeCard(card: VerdictCard, language: Language): VerdictCard {
  const parsed = VerdictCardSchema.safeParse(card);
  if (parsed.success) {
    return parsed.data;
  }

  const fallback = FALLBACK_COPY[language];
  return {
    schema_version: "2.1.0",
    request_id: card.request_id,
    content_hash: card.content_hash,
    cached: card.cached,
    private_mode_used: card.private_mode_used,
    verdict: {
      status: "UNVERIFIED",
      trust_score: null,
      confidence: 0,
      overrides_triggered: ["PRIMARY_SUBNET_UNAVAILABLE"],
      headline: fallback.headline,
      reasons: [UNVERIFIED_REASON[language]],
    },
    sources: [],
    signals: card.signals,
    telemetry: card.telemetry,
  };
}

function parseCost(value: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Builds the adapter configuration from the process environment (SPEC 9.5). */
export function loadAdapterConfigs(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch
): AdapterConfigs {
  return {
    bitmind: {
      apiKey: env.BITMIND_API_KEY ?? "",
      baseUrl: env.BITMIND_BASE_URL,
      costUsd: parseCost(env.COST_BITMIND_USD, 0.002),
      fetchImpl,
    },
    desearch: {
      apiKey: env.DESEARCH_API_KEY ?? "",
      baseUrl: env.DESEARCH_BASE_URL,
      costUsd: parseCost(env.COST_DESEARCH_USD, 0.001),
      fetchImpl,
    },
    chutes: {
      apiKey: env.CHUTES_API_KEY ?? "",
      modelId: env.CHUTES_MODEL_ID ?? "",
      baseUrl: env.CHUTES_BASE_URL,
      costPer1kTokens: parseCost(env.COST_CHUTES_PER_1K_TOKENS, 0.0005),
      fetchImpl,
    },
    trishool: {
      apiKey: env.TRISHOOL_API_KEY ?? "",
      modelId: env.TRISHOOL_MODEL_ID,
      baseUrl: env.TRISHOOL_BASE_URL,
      costUsd: parseCost(env.COST_TRISHOOL_USD, 0.0005),
      fetchImpl,
    },
    targon: {
      apiKey: env.TARGON_API_KEY ?? "",
      modelId: env.TARGON_MODEL_ID ?? "",
      baseUrl: env.TARGON_BASE_URL,
      costUsd: parseCost(env.COST_TARGON_USD, 0.0015),
      fetchImpl,
    },
  };
}
