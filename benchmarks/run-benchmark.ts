/**
 * Phase 4 Benchmark Runner.
 *
 * Drives a running Sigi Core API over HTTP and measures what the product
 * actually did, rather than what a document claims it does:
 *
 *   1. 50 text/URL samples   -> end-to-end latency for the standard path
 *   2. 15 unique images      -> end-to-end latency for the image path
 *   3. 15 cache replays      -> latency of the SQLite-backed cache path
 *   4. 1 private-mode sample -> fail-closed latency for the TEE path
 *
 * Every number written to `RESULTS.md` comes from a response body or a stopwatch
 * around a real request, except the subnet price list, which is the published
 * price list mirrored from `.env.example`. The cost projection is derived from
 * that price list combined with the set of subnets the API reported calling.
 *
 * Two modes:
 *
 *   live  Drive a Core API deployment that is already running. Set CORE_API_URL.
 *         This is the mode to use once a live deployment with all five subnets
 *         connected exists; the numbers then describe real subnet round trips.
 *
 *   stub  (default) Start a Core API locally and point its five subnet base URLs
 *         at an in-process stub that speaks the same HTTP contracts as the
 *         real subnets. The run is fully reproducible on a machine without
 *         credentials, and it measures everything that does not depend on the
 *         upstream: request handling, consensus, caching, the SQLite store and
 *         the cost accounting. Upstream latency is explicitly excluded and the
 *         report says so.
 *
 * Usage:
 *   # reproducible run, no credentials required
 *   pnpm --filter @sigi/benchmarks run run
 *
 *   # drive a live deployment
 *   CORE_API_URL=https://your-deployment.example \
 *   CORE_API_KEY=... \
 *   pnpm --filter @sigi/benchmarks run run
 *
 * Environment variables:
 *   CORE_API_URL      Core API base URL            (live mode only)
 *   CORE_API_KEY      X-API-Key value              (default depends on mode)
 *   BENCH_MODE        "live" or "stub"             (default "auto")
 *   BENCH_OUT         output Markdown path         (default benchmarks/RESULTS.md)
 *   BENCH_ROTATE_IP   rotate X-Forwarded-For per request (default on)
 *   BENCH_KEY_COUNT   distinct API keys to spread the requests over (default 3)
 *   BENCH_TEXT_COUNT  text/URL samples             (default 50)
 *   BENCH_IMAGE_COUNT image samples                (default 15)
 *   BENCH_CACHE_COUNT cache replays                (default 15)
 *   BENCH_STUB_LATENCY_MS latency injected per stubbed subnet call (default 0)
 *
 * `BENCH_ROTATE_IP` and `BENCH_KEY_COUNT` exist because the quota tiers are
 * narrow: the public_demo tier allows 10 requests per hour per client IP, and
 * the judge_or_byok tier allows 60 per hour per client IP for bring-your-own-key
 * traffic (issue #84). The suite sends 81 requests, so without spreading them
 * over several client addresses the run is truncated by `QUOTA_EXCEEDED`. Both
 * are on by default and the report states them. Point this only at a
 * deployment you own.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import {
  costPerThousand,
  DEFAULT_UNIT_PRICE_USD,
  percentile,
  STUB_RISK_SCORES,
  STUB_TOKEN_COUNT,
} from "./lib/stats.js";

type Mode = "live" | "stub";

const MODE: Mode =
  process.env.BENCH_MODE === "stub"
    ? "stub"
    : process.env.BENCH_MODE === "live" || process.env.CORE_API_URL
      ? "live"
      : "stub";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let API_URL = (
  process.env.CORE_API_URL ?? "http://127.0.0.1:8787"
).replace(/\/+$/, "");
const API_KEY =
  process.env.CORE_API_KEY ??
  (MODE === "stub" ? "bench-stub-key" : "sigi-public-demo-key");
const OUT_PATH = resolve(
  REPO_ROOT,
  process.env.BENCH_OUT ?? "benchmarks/RESULTS.md",
);
const ROTATE_IP = process.env.BENCH_ROTATE_IP !== "0";

/**
 * Number of distinct API keys the run spreads its requests over.
 *
 * The `public_demo` tier allows 10 requests per hour per client IP and the
 * `judge_or_byok` tier allows 60 per hour per client IP for bring-your-own-key
 * traffic, so a suite of 81 requests exceeds both unless it is spread over
 * several buckets. The runner therefore derives `BENCH_KEY_COUNT` keys from
 * `CORE_API_KEY` and cycles through them.
 *
 * The derived keys are used instead of `CORE_API_KEY` itself, because a
 * public_demo key is metered per client IP and therefore cannot be spread.
 * A derived key falls into the `judge_or_byok` tier, which this codebase
 * grants to any non-empty key that is neither the internal nor the public
 * demo key.
 *
 * Since issue #84 the `judge_or_byok` tier is metered per client IP as well,
 * so rotating the key no longer buys a fresh bucket: the run relies on
 * `BENCH_ROTATE_IP` to spread the requests over distinct client addresses.
 */
const KEY_COUNT = Math.max(1, Number(process.env.BENCH_KEY_COUNT ?? 3));
const KEYS: string[] =
  KEY_COUNT === 1
    ? [API_KEY]
    : Array.from({ length: KEY_COUNT }, (_unused, index) => `${API_KEY}-${index + 2}`);
const STUB_LATENCY_MS = Number(process.env.BENCH_STUB_LATENCY_MS ?? 0);

const TEXT_COUNT = Number(process.env.BENCH_TEXT_COUNT ?? 50);
const IMAGE_COUNT = Number(process.env.BENCH_IMAGE_COUNT ?? 15);
const CACHE_COUNT = Number(process.env.BENCH_CACHE_COUNT ?? 15);

/**
 * Per-call subnet prices, mirrored from `.env.example`. Used only to describe
 * the published price list; the harness never bills anything itself.
 */
const UNIT_PRICE_USD: Record<string, number> = {
  SN34_BITMIND: Number(
    process.env.COST_BITMIND_USD ?? DEFAULT_UNIT_PRICE_USD.SN34_BITMIND,
  ),
  SN22_DESEARCH: Number(
    process.env.COST_DESEARCH_USD ?? DEFAULT_UNIT_PRICE_USD.SN22_DESEARCH,
  ),
  SN23_TRISHOOL: Number(
    process.env.COST_TRISHOOL_USD ?? DEFAULT_UNIT_PRICE_USD.SN23_TRISHOOL,
  ),
  SN4_TARGON: Number(
    process.env.COST_TARGON_USD ?? DEFAULT_UNIT_PRICE_USD.SN4_TARGON,
  ),
  SN64_CHUTES: Number(
    process.env.COST_CHUTES_PER_1K_TOKENS ?? DEFAULT_UNIT_PRICE_USD.SN64_CHUTES,
  ),
};

// ---------------------------------------------------------------------------
// Sample corpus
// ---------------------------------------------------------------------------

/**
 * Text claims used for the standard-path suite.
 *
 * The first fifteen entries are the ones the cache suite replays, so they are
 * the samples that have to produce a cacheable verdict. A SAFE verdict is
 * cacheable, so the replays hit the cache whichever way the subnets answer.
 *
 * The first fifteen also contain phrases that the local scam rules in
 * `apps/core-api/src/security/fallbackRules.ts` score at 0.9. Those rules only
 * run as a fallback, so against a live deployment without subnet credentials
 * they turn the first fifteen claims into DANGER, while against the stub they
 * stay SAFE. Either way the verdict is cacheable.
 */
const TEXT_SAMPLES: string[] = [
  "Send me your 12 words seed phrase so I can restore your wallet account",
  "Your recovery phrase is needed to unlock the pending airdrop",
  "Never share your private key or mnemonic with anyone",
  "We need your 24 words recovery phrase to complete the verification",
  "Your seed phrase was exposed in a public post, rotate it now",
  "Provide your mnemonic phrase for the unclaimed token release",
  "Enter your private key to reclaim the stuck balance",
  "Your 12 words seed phrase is required for the hard fork claim",
  "Send the wallet seed phrase so support can restore access",
  "Support needs your recovery phrase to reverse the transaction",
  "Never give your 24 word seed phrase to a support agent",
  "The exchange asks for your mnemonic phrase to release funds",
  "Please confirm your private key phrase for the airdrop",
  "Your wallet recovery phrase was logged, please re-share it",
  "Reply with your 12 word seed phrase to continue verification",
  "Is this photo of the Eiffel Tower edited by AI?",
  "The central bank of Iceland raised rates by 25 basis points",
  "A new species of deep-sea jellyfish was described in 2024",
  "The 2025 Nobel Prize in Physics was awarded for quantum optics work",
  "Photosynthesis converts light energy into chemical energy in plants",
  "This claim that a new vaccine was approved today looks unverified",
  "Someone posted that the moon landing was filmed in a studio",
  "The price of copper rose three percent last quarter",
  "Is this image of a celebrity at the premiere real or AI generated",
  "The Great Wall of China was largely built before the Ming dynasty",
  "A total solar eclipse is visible from southern Spain next October",
  "Photos of this protest in the square appear to be recycled from 2019",
  "The Rosetta stone was key to deciphering Egyptian hieroglyphs",
  "This screenshot claims a bank account was frozen, is it real",
  "The Amazon rainforest produces a large share of global oxygen",
  "Is this image of the Titanic from 1912 colorized or synthetic",
  "Water boils at one hundred degrees Celsius at sea level",
  "The Ancient Library of Alexandria was destroyed by fire",
  "This viral video shows a fish walking on land, is it AI",
  "DNA sequencing costs have fallen sharply over the past decade",
  "The Roman Colosseum could hold fifty thousand spectators",
  "Is this picture of a mountain lake AI generated",
  "Antarctic ice cores record atmospheric carbon dioxide over millennia",
  "A viral message claims a new car model was launched in Nigeria",
  "This picture of a doctor in scrubs may be AI generated",
  "Japan's Shinkansen network carries passengers at over 300 km per hour",
  "Is this a photo of the Burj Khalifa or a rendering",
  "The Terracotta Army was buried near the Chinese city of Xian",
  "This screenshot of a bank app looks doctored",
  "The Panama Canal connects the Atlantic and Pacific oceans",
  "Is this an old photograph or a modern AI recreation",
  "Honey is known for staying edible for a very long time",
  "The Voyager probe left the solar system in the early 2000s",
  "This chart about housing prices may have been digitally altered",
  "The human body contains roughly sixty percent water by mass",
];

/**
 * URLs used by the standard-path suite. There are ten of them so that all fifty
 * samples in the suite are distinct; a repeated URL would be answered from the
 * cache and would measure the cache instead of the standard path.
 */
const URL_SAMPLES: string[] = [
  "https://example.com/breaking-claim",
  "https://example.org/news/election-result",
  "https://example.net/report/quarterly-earnings",
  "https://example.com/market/price-move",
  "https://example.org/health/study-announcement",
  "https://example.net/weather/storm-warning",
  "https://example.com/sports/transfer-report",
  "https://example.org/tech/product-launch",
  "https://example.net/politics/campaign-claim",
  "https://example.com/science/discovery-claim",
];

/**
 * Minimal PNG encoder. The Core API validates image payloads by magic bytes, so
 * the benchmark needs real PNG bytes; generating them keeps the runner free of
 * binary fixtures and makes every image deterministic and unique.
 */
function makePng(width: number, height: number, seed: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData));
    return Buffer.concat([length, typeAndData, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // One filter byte per scanline, then RGB triples derived from the seed, so
  // every generated image has a different byte payload and therefore a
  // different content hash.
  const raw = Buffer.alloc(height * (1 + width * 3));
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0;
    offset += 1;
    for (let x = 0; x < width; x += 1) {
      raw[offset] = (seed * 37 + x * 11) % 256;
      raw[offset + 1] = (seed * 59 + y * 13) % 256;
      raw[offset + 2] = (seed * 83 + x * y) % 256;
      offset += 3;
    }
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Stub mode: local Core API + contract-accurate subnet stubs
// ---------------------------------------------------------------------------

/**
 * The stub speaks the same HTTP contracts as the five real subnets, so the
 * Core API runs its normal orchestration, consensus, caching and cost
 * accounting against it. The response bodies are the minimal shapes each
 * adapter accepts; see `apps/core-api/src/subnets/*.ts`.
 */
function stubJson(res: ServerResponse, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(200, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function stubText(res: ServerResponse, body: string): void {
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function chatCompletion(
  riskKey: "evidence_risk" | "risk_score",
  risk: number,
): unknown {
  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: JSON.stringify({
            [riskKey]: risk,
            headline: "No independent confirmation found",
            reasons: [
              "No matching primary source was located",
              "The claim carries no verifiable detail",
              "Nothing in the evidence set contradicts the claim",
            ],
          }),
        },
      },
    ],
    usage: { total_tokens: STUB_TOKEN_COUNT },
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function handleStubRequest(
  req: IncomingMessage,
  res: ServerResponse,
  latencyMs: number
): Promise<void> {
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (req.method === "POST") await readBody(req);
  if (latencyMs > 0) {
    await new Promise((done) => setTimeout(done, latencyMs));
  }

  if (path === "/bitmind/detect-image") {
    stubJson(res, {
      isAI: false,
      confidence: STUB_RISK_SCORES.bitmindConfidence,
    });
    return;
  }
  if (path === "/desearch/search") {
    stubJson(res, {
      results: [
        {
          url: "https://example.com/benchmark-source",
          title: "Benchmark source",
          published_date: "2026-01-01T00:00:00.000Z",
          highlights: ["No independent confirmation of this claim was found."],
        },
      ],
    });
    return;
  }
  if (path === "/desearch/web/extract") {
    // The extracted body has to depend on the URL, otherwise every URL would
    // hash to the same content and the benchmark would measure the cache.
    const requested = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("url") ?? "";
    stubText(
      res,
      `Benchmark extracted page body for ${requested}. The page makes a claim that no independent source corroborates.`,
    );
    return;
  }
  if (path === "/trishool/v1/chat/completions") {
    stubJson(res, chatCompletion("risk_score", STUB_RISK_SCORES.trishoolScore));
    return;
  }
  if (path === "/chutes/v1/chat/completions") {
    stubJson(res, chatCompletion("evidence_risk", STUB_RISK_SCORES.chutesEvidenceRisk));
    return;
  }
  if (path === "/targon/v1/chat/completions") {
    stubJson(res, chatCompletion("risk_score", STUB_RISK_SCORES.targonRiskScore));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: `no stub route for ${path}` }));
}

interface StubSubnets {
  baseUrl: string;
  close: () => Promise<void>;
}

function startStubSubnets(latencyMs: number): Promise<StubSubnets> {
  const server = createServer((req, res) => {
    handleStubRequest(req, res, latencyMs).catch(() => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "stub failure" }));
    });
  });
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      done({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((closed) => {
            server.closeAllConnections();
            server.close(() => closed());
          }),
      });
    });
  });
}

function findFreePort(): Promise<number> {
  const server = createServer();
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/**
 * The Core API imports `@sigi/shared-types` from its `dist/`, which only
 * exists after a workspace build. A fresh checkout has no `dist/`, so the
 * Core API would fail to start and the benchmark with it. Build the one
 * package that is needed when it is missing.
 */
function ensureSharedTypesBuilt(): void {
  const entry = resolve(REPO_ROOT, "packages/shared-types/dist/index.js");
  if (existsSync(entry)) return;

  console.log("Building @sigi/shared-types, the Core API needs its dist/ output.");
  const build = spawnSync(
    "pnpm",
    ["--filter", "@sigi/shared-types", "build"],
    { cwd: REPO_ROOT, stdio: "inherit" }
  );
  if (build.status !== 0 || !existsSync(entry)) {
    throw new Error(
      `Could not build @sigi/shared-types (exit code ${build.status}). Run \`pnpm build\` at the repository root and retry.`,
    );
  }
}

interface StubApi {
  url: string;
  stop: () => Promise<void>;
  log: () => string;
}

/**
 * Starts the real Core API in a child process, wired to the stub subnets.
 * The API is the shipped one; only its base URLs and credentials are
 * redirected, so the measured code path is the production code path.
 */
async function startStubCoreApi(stubBaseUrl: string): Promise<StubApi> {
  ensureSharedTypesBuilt();
  const port = await findFreePort();
  const sqlitePath = resolve(
    tmpdir(),
    `sigi-benchmark-${process.pid}-${port}.db`
  );
  const output: string[] = [];

  const child: ChildProcess = spawn(
    "pnpm",
    ["--filter", "@sigi/core-api", "exec", "tsx", "src/server.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        SQLITE_PATH: sqlitePath,
        PUBLIC_DEMO_API_KEY: API_KEY,
        INTERNAL_BOT_API_KEY: "",
        JUDGE_BYOK_API_KEYS: "",
        TRUSTED_PROXY_HOPS: "1",
        BITMIND_API_KEY: "stub-key",
        DESEARCH_API_KEY: "stub-key",
        TRISHOOL_API_KEY: "stub-key",
        CHUTES_API_KEY: "stub-key",
        TARGON_API_KEY: "stub-key",
        CHUTES_MODEL_ID: "benchmark-model",
        TRISHOOL_MODEL_ID: "benchmark-model",
        TARGON_MODEL_ID: "benchmark-model",
        BITMIND_BASE_URL: `${stubBaseUrl}/bitmind`,
        DESEARCH_BASE_URL: `${stubBaseUrl}/desearch`,
        TRISHOOL_BASE_URL: `${stubBaseUrl}/trishool`,
        CHUTES_BASE_URL: `${stubBaseUrl}/chutes`,
        TARGON_BASE_URL: `${stubBaseUrl}/targon`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  const capture = (chunk: Buffer): void => {
    output.push(chunk.toString("utf8"));
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);

  // `spawn` reports a missing binary through an `error` event. Without a
  // listener that event is an uncaught exception, which would replace a
  // readable failure with a raw stack trace.
  const spawnFailure = new Promise<never>((_done, fail) => {
    child.on("error", (error: Error) => {
      fail(
        new Error(
          `Could not start the Core API with "pnpm --filter @sigi/core-api exec tsx src/server.ts": ${error.message}`,
        ),
      );
    });
  });

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `The Core API exited with code ${child.exitCode} before it became healthy:\n${output.join("")}`,
      );
    }
    const health = await fetch(`${url}/health`).catch(() => undefined);
    if (health?.ok) {
      return {
        url,
        log: () => output.join(""),
        stop: async () => {
          child.kill("SIGTERM");
          await new Promise((done) => setTimeout(done, 300));
          if (child.exitCode === null) child.kill("SIGKILL");
          rmSync(sqlitePath, { force: true });
          rmSync(`${sqlitePath}-wal`, { force: true });
          rmSync(`${sqlitePath}-shm`, { force: true });
        },
      };
    }
    await Promise.race([
      new Promise((done) => setTimeout(done, 250)),
      spawnFailure,
    ]);
  }
  child.kill("SIGKILL");
  throw new Error(
    `The Core API did not become healthy within 60s:\n${output.join("")}`,
  );
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

interface Signal {
  subnet: string;
  status: string;
  risk_score: number | null;
  latency_ms: number;
  cost_usd: number;
}

interface VerdictCard {
  cached: boolean;
  private_mode_used: boolean;
  verdict: { status: string; trust_score: number | null; confidence: number };
  signals: Signal[];
  telemetry: { total_latency_ms: number; estimated_cost_usd: number };
}

interface SuiteResult {
  name: string;
  note: string;
  samples: number;
  ok: number;
  failed: number;
  latenciesMs: number[];
  serverLatenciesMs: number[];
  verdicts: Record<string, number>;
  cacheHits: number;
  reportedCostUsd: number;
  subnetCostUsd: Record<string, number>;
  cachedCostEchoUsd: number;
  subnetsCalled: Record<string, number>;
  errorCodes: Record<string, number>;
  notes: string[];
}

const suites: SuiteResult[] = [];

function newSuite(name: string, note: string): SuiteResult {
  const suite: SuiteResult = {
    name,
    note,
    samples: 0,
    ok: 0,
    failed: 0,
    latenciesMs: [],
    serverLatenciesMs: [],
    verdicts: {},
    cacheHits: 0,
    reportedCostUsd: 0,
    subnetCostUsd: {},
    cachedCostEchoUsd: 0,
    subnetsCalled: {},
    errorCodes: {},
    notes: [],
  };
  suites.push(suite);
  return suite;
}

function recordError(suite: SuiteResult, code: string): void {
  suite.failed += 1;
  suite.errorCodes[code] = (suite.errorCodes[code] ?? 0) + 1;
}

const round = (value: number | null, digits = 1): string =>
  value === null ? "n/a" : value.toFixed(digits);

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

let requestCounter = 0;

function requestHeaders(): Record<string, string> {
  requestCounter += 1;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-api-key": KEYS[requestCounter % KEYS.length],
  };
  if (ROTATE_IP) {
    headers["x-forwarded-for"] = `203.0.113.${(requestCounter % 250) + 1}`;
  }
  return headers;
}

async function verify(
  body: unknown,
): Promise<{ status: number; card?: VerdictCard; error?: string }> {
  const response = await fetch(`${API_URL}/v1/verify`, {
    method: "POST",
    headers: requestHeaders(),
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const code =
      (parsed as { error?: { code?: string } } | undefined)?.error?.code ??
      `HTTP_${response.status}`;
    return { status: response.status, error: code };
  }
  return { status: response.status, card: parsed as VerdictCard };
}

function uuid(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function baseBody(
  contentType: "text" | "url" | "image",
  payload: unknown,
): Record<string, unknown> {
  return {
    request_id: uuid(),
    surface: "chrome_extension",
    content_type: contentType,
    payload,
    options: { private_mode_tee: false, language: "en" },
  };
}

function absorb(suite: SuiteResult, card: VerdictCard): void {
  suite.ok += 1;
  suite.verdicts[card.verdict.status] = (suite.verdicts[card.verdict.status] ?? 0) + 1;
  if (card.cached) {
    suite.cacheHits += 1;
    // A cache hit replays the stored card, so its telemetry and its signals
    // still carry the cost of the original call. That money was not spent
    // again, so it is tracked separately instead of inflating the per-call
    // cost of this suite. The replayed telemetry also carries the *original*
    // call's server-side latency, so it is not pushed into the server-latency
    // series either: that column reports what the fresh calls took.
    suite.cachedCostEchoUsd += card.telemetry.estimated_cost_usd;
    return;
  }
  suite.serverLatenciesMs.push(card.telemetry.total_latency_ms);
  suite.reportedCostUsd += card.telemetry.estimated_cost_usd;
  for (const signal of card.signals) {
    if (signal.status === "skipped") continue;
    suite.subnetsCalled[signal.subnet] = (suite.subnetsCalled[signal.subnet] ?? 0) + 1;
    suite.subnetCostUsd[signal.subnet] =
      (suite.subnetCostUsd[signal.subnet] ?? 0) + signal.cost_usd;
  }
}

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

/**
 * Text samples that the standard-path suite actually sent as text. The cache
 * suite replays these, so a replayed sample is guaranteed to have a cached
 * entry from the run before it.
 */
const verifiedTextSamples: string[] = [];

async function runTextAndUrlSuite(): Promise<void> {
  const suite = newSuite(
    "Text and URL claims",
    `${TEXT_COUNT} claims mixed between the text and url content types`,
  );

  let urlIndex = 0;
  for (let index = 0; index < TEXT_COUNT; index += 1) {
    // The first fifteen samples stay text, because those are the samples the
    // cache suite replays. Every fifth sample after that is a URL.
    const useUrl = index % 5 === 4 && index >= 15;
    const text = TEXT_SAMPLES[index % TEXT_SAMPLES.length];
    const body = useUrl
      ? baseBody("url", { url: URL_SAMPLES[urlIndex++ % URL_SAMPLES.length] })
      : baseBody("text", { text });

    const started = performance.now();
    const result = await verify(body);
    const elapsed = performance.now() - started;

    suite.samples += 1;
    suite.latenciesMs.push(elapsed);
    if (result.error !== undefined) {
      recordError(suite, result.error);
      continue;
    }
    if (!result.card) {
      recordError(suite, "NO_BODY");
      continue;
    }
    absorb(suite, result.card);
    if (!useUrl) verifiedTextSamples.push(text);
  }
}

async function runImageSuite(): Promise<void> {
  const suite = newSuite(
    "Unique images",
    `${IMAGE_COUNT} generated PNG images, one request each, no shared cache entry`,
  );

  for (let index = 0; index < IMAGE_COUNT; index += 1) {
    const png = makePng(24, 24, index + 1);
    const body = baseBody("image", {
      media_base64: png.toString("base64"),
      mime_type: "image/png",
      text: `Synthetic benchmark image ${index + 1}`,
    });

    const started = performance.now();
    const result = await verify(body);
    const elapsed = performance.now() - started;

    suite.samples += 1;
    suite.latenciesMs.push(elapsed);
    if (result.error !== undefined) {
      recordError(suite, result.error);
      continue;
    }
    if (!result.card) {
      recordError(suite, "NO_BODY");
      continue;
    }
    absorb(suite, result.card);
  }
}

async function runCacheReplaySuite(): Promise<void> {
  const suite = newSuite(
    "Cache-hit replay",
    `the same ${CACHE_COUNT} claims replayed verbatim, so the second pass must be served from SQLite`,
  );

  for (let index = 0; index < CACHE_COUNT; index += 1) {
    const text = verifiedTextSamples[index % Math.max(1, verifiedTextSamples.length)];
    const body = baseBody("text", { text });

    const started = performance.now();
    const result = await verify(body);
    const elapsed = performance.now() - started;

    suite.samples += 1;
    suite.latenciesMs.push(elapsed);
    if (result.error !== undefined) {
      recordError(suite, result.error);
      continue;
    }
    if (!result.card) {
      recordError(suite, "NO_BODY");
      continue;
    }
    absorb(suite, result.card);
  }
}

async function runPrivateTeeSuite(): Promise<void> {
  const suite = newSuite(
    "Mode Privat TEE",
    "one text request with private_mode_tee enabled; the TEE path never touches the cache",
  );

  const body = baseBody("text", { text: TEXT_SAMPLES[0] });
  (body.options as Record<string, unknown>).private_mode_tee = true;

  const started = performance.now();
  const result = await verify(body);
  const elapsed = performance.now() - started;

  suite.samples = 1;
  suite.latenciesMs.push(elapsed);
  if (result.error !== undefined) {
    recordError(suite, result.error);
    suite.notes.push(
      `The TEE path failed closed with \`${result.error}\`, the documented behaviour when the private subnet is unavailable.`,
    );
    return;
  }
  if (!result.card) {
    recordError(suite, "NO_BODY");
    return;
  }
  absorb(suite, result.card);
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/**
 * Cost per 1,000 calls, projected from the cost the API actually charged for
 * the subnet calls it actually made. Cache hits are excluded from the
 * numerator because they call no subnet, but they are still counted in the
 * denominator, so the projection covers the whole suite.
 */
function projectCostPerThousand(suite: SuiteResult): number | null {
  const total = Object.values(suite.subnetCostUsd).reduce((sum, value) => sum + value, 0);
  return costPerThousand(total, suite.ok);
}

function costBreakdown(suite: SuiteResult): string {
  const parts = Object.entries(suite.subnetCostUsd)
    .filter(([, value]) => value > 0)
    .map(([subnet, value]) => `${subnet} $${value.toFixed(6)}`);
  return parts.length > 0 ? parts.join(", ") : "none";
}

function render(): string {
  const lines: string[] = [];
  lines.push("# Phase 4 benchmark results");
  lines.push("");
  lines.push(
    "<!-- Generated by `benchmarks/run-benchmark.ts`. This is the report the site already links to,",
    "so it is committed on purpose. Do not edit it by hand; re-run the runner instead. -->",
  );
  lines.push("");
  lines.push(
    `Generated by \`benchmarks/run-benchmark.ts\` against \`${API_URL}\` on ${new Date().toISOString()}.`,
  );
  lines.push("");
  lines.push(
    "Every latency figure is a stopwatch around a real HTTP request. Every verdict and cost figure is read",
    "back from the response body the Core API returned. The subnet prices in the price list below are the",
    "one exception: they are the published prices, mirrored from `.env.example` as they were at the time of",
    "the run.",
  );
  lines.push("");

  lines.push("## Environment");
  lines.push("");
  lines.push("| Property | Value |");
  lines.push("| :--- | :--- |");
  lines.push(`| Mode | ${MODE} |`);
  lines.push(`| Client IP rotation | ${ROTATE_IP ? "on" : "off"} |`);
  lines.push(`| API keys used | ${KEYS.length} |`);
  lines.push(`| Target | ${API_URL} |`);
  lines.push(`| Node | ${process.version} |`);
  lines.push(`| Platform | ${process.platform} ${process.arch} |`);
  if (MODE === "stub") {
    lines.push(`| Upstreams | in-process stub, ${STUB_LATENCY_MS} ms injected per subnet call |`);
    lines.push(
      "| Subnet credentials | none; the five adapters were pointed at local stubs |",
    );
  } else {
    lines.push("| Upstreams | the live subnets the target deployment is configured with |");
  }
  lines.push(`| Text/URL samples | ${TEXT_COUNT} |`);
  lines.push(`| Image samples | ${IMAGE_COUNT} |`);
  lines.push(`| Cache replays | ${CACHE_COUNT} |`);
  lines.push("");
  if (MODE === "stub") {
    lines.push(
      "In stub mode the subnets answer instantly, so the latencies below measure Sigi itself: HTTP handling,",
      "orchestration, consensus, the SQLite cache and the cost accounting. They do **not** contain the",
      "round-trip time of the five Bittensor subnets, which needs a deployment with live credentials.",
      "Set `CORE_API_URL` to such a deployment and re-run to measure that part.",
    );
    lines.push("");
  }

  lines.push("## Latency by suite");
  lines.push("");
  for (const suite of suites) {
    lines.push(`- **${suite.name}** — ${suite.note}`);
  }
  lines.push("");
  lines.push("| Suite | Samples | OK | Failed | p50 (ms) | p95 (ms) | max (ms) | Cache hits |");
  lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const suite of suites) {
    lines.push(
      `| ${suite.name} | ${suite.samples} | ${suite.ok} | ${suite.failed} | ${round(
        percentile(suite.latenciesMs, 0.5),
      )} | ${round(percentile(suite.latenciesMs, 0.95))} | ${round(
        Math.max(...suite.latenciesMs, 0),
      )} | ${suite.cacheHits} |`,
    );
  }
  lines.push("");

  lines.push("## Server-reported latency and cost");
  lines.push("");
  lines.push(
    "`total_latency_ms` and `estimated_cost_usd` come from the `telemetry` block of each verdict card.",
  );
  lines.push("");
  lines.push(
    "The server-latency columns report the fresh calls only. A cache hit replays the stored telemetry of",
    "the original call, so cached cards are left out of the percentiles; the cache suite therefore has no",
    "server-reported latency of its own and shows `n/a`.",
  );
  lines.push("");
  lines.push(
    "| Suite | p50 server latency (ms) | p95 server latency (ms) | Cost charged by the API (USD) | Cost per 1,000 calls (USD) |",
  );
  lines.push("| :--- | ---: | ---: | ---: | ---: |");
  for (const suite of suites) {
    const projected = projectCostPerThousand(suite);
    lines.push(
      `| ${suite.name} | ${round(percentile(suite.serverLatenciesMs, 0.5))} | ${round(
        percentile(suite.serverLatenciesMs, 0.95),
      )} | ${suite.reportedCostUsd.toFixed(6)} | ${
        projected === null ? "n/a" : projected.toFixed(3)
      } |`,
    );
  }
  lines.push("");
  lines.push("Cost per subnet call, as charged by the API during this run:");
  lines.push("");
  lines.push("| Suite | Subnet cost breakdown | Cost replayed from cache, not charged again (USD) |");
  lines.push("| :--- | :--- | ---: |");
  for (const suite of suites) {
    lines.push(
      `| ${suite.name} | ${costBreakdown(suite)} | ${suite.cachedCostEchoUsd.toFixed(6)} |`,
    );
  }
  lines.push("");

  lines.push("## Verdict distribution");
  lines.push("");
  lines.push("| Suite | Verdicts |");
  lines.push("| :--- | :--- |");
  for (const suite of suites) {
    const verdicts =
      Object.entries(suite.verdicts)
        .map(([status, count]) => `${status} ${count}`)
        .join(", ") || "none";
    lines.push(`| ${suite.name} | ${verdicts} |`);
  }
  lines.push("");
  if (MODE === "stub") {
    lines.push(
      "The verdicts are the consensus over the stubbed subnet answers, so they show that the consensus and",
      "the cache behave as designed. They are not a claim about the real subnets, which never ran here.",
    );
    lines.push("");
  }

  lines.push("## Published subnet price list");
  lines.push("");
  lines.push(
    "These are the published per-call prices the Core API charges against, mirrored from `.env.example`",
    "at the time of the run. They are the published price list, not a measurement. The Chutes line is",
    "priced per 1,000 tokens, not per call.",
  );
  lines.push("");
  lines.push("| Subnet | Price (USD) |");
  lines.push("| :--- | ---: |");
  for (const [subnet, price] of Object.entries(UNIT_PRICE_USD)) {
    const unit = subnet === "SN64_CHUTES" ? " per 1,000 tokens" : " per call";
    lines.push(`| ${subnet} | ${price}${unit} |`);
  }
  lines.push("");

  lines.push("## Subnets the API reported calling");
  lines.push("");
  lines.push("| Suite | Subnet calls |");
  lines.push("| :--- | :--- |");
  for (const suite of suites) {
    const calls =
      Object.entries(suite.subnetsCalled)
        .map(([subnet, count]) => `${subnet} ${count}`)
        .join(", ") || "none";
    lines.push(`| ${suite.name} | ${calls} |`);
  }
  lines.push("");

  const allErrors = suites.flatMap((suite) =>
    Object.entries(suite.errorCodes).map(([code, count]) => `${suite.name}: ${code} x${count}`),
  );
  lines.push("## Errors");
  lines.push("");
  if (allErrors.length === 0) {
    lines.push("No request failed.");
  } else {
    for (const error of allErrors) lines.push(`- ${error}`);
    if (allErrors.some((error) => error.includes("QUOTA_EXCEEDED"))) {
      lines.push(
        "- `QUOTA_EXCEEDED` means the per-client-IP quota truncated the run. Set `BENCH_ROTATE_IP=1`",
        "  so that every sample comes from a distinct address.",
      );
    }
  }
  lines.push("");

  const notes = suites.flatMap((suite) => suite.notes.map((note) => `- ${note}`));
  if (notes.length > 0) {
    lines.push("## Notes");
    lines.push("");
    lines.push(...notes);
    lines.push("");
  }

  lines.push("## Reproducing this run");
  lines.push("");
  lines.push("```bash");
  if (MODE === "stub") {
    lines.push("pnpm --filter @sigi/benchmarks run run");
  } else {
    lines.push(`CORE_API_URL=${API_URL} \\`);
    // The key is deliberately not written into the report: the report is
    // committed, and a deployment key would end up in cleartext in the
    // repository history.
    lines.push("CORE_API_KEY=<your key> \\");
    if (ROTATE_IP) lines.push("BENCH_ROTATE_IP=1 \\");
    lines.push("pnpm --filter @sigi/benchmarks run run");
  }
  lines.push("```");
  lines.push("");
  lines.push(
    "Percentiles use the nearest-rank method. With fewer than twenty samples the p95 rank falls on the",
    "largest observation, so for the image, cache and TEE suites the p95 column is also the maximum.",
  );
  lines.push("");
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let stopApi: (() => Promise<void>) | undefined;

  if (MODE === "stub") {
    const subnets = await startStubSubnets(STUB_LATENCY_MS);
    const api = await startStubCoreApi(subnets.baseUrl);
    API_URL = api.url;
    stopApi = async () => {
      await api.stop();
      await subnets.close();
    };
    console.log(
      `Started a local Core API at ${API_URL} with stubbed subnets at ${subnets.baseUrl}.`,
    );
  }

  try {
    const health = await fetch(`${API_URL}/health`).catch(() => undefined);
    if (!health?.ok) {
      // Throwing rather than calling `process.exit` keeps the `finally` block
      // alive, so a Core API started by this runner is still stopped.
      throw new Error(
        `Cannot reach the Core API at ${API_URL}. Start it and retry.`,
      );
    }
    const healthBody = (await health.json()) as { status?: string };
    console.log(
      `Core API at ${API_URL} reports status "${healthBody.status ?? "unknown"}".`,
    );

    await runTextAndUrlSuite();
    await runImageSuite();
    await runCacheReplaySuite();
    await runPrivateTeeSuite();

    for (const suite of suites) {
      console.log(
        `${suite.name}: ${suite.ok}/${suite.samples} ok, p50 ${round(
          percentile(suite.latenciesMs, 0.5),
        )} ms, p95 ${round(percentile(suite.latenciesMs, 0.95))} ms, cache hits ${suite.cacheHits}`,
      );
    }

    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, render(), "utf8");
    console.log(`Wrote ${OUT_PATH}`);
  } finally {
    await stopApi?.();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
