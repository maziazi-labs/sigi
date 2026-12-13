import type { SubnetSignal } from "@sigi/shared-types";

const DEFAULT_BASE_URL = "https://api.desearch.ai";
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_COST_USD = 0.001;

export interface DesearchConfig {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  costUsd?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  deadlineSignal?: AbortSignal;
}

export type DesearchInput =
  | { kind: "text"; query: string }
  | { kind: "x"; query: string }
  | { kind: "url"; url: string };

export interface DesearchSource {
  title: string;
  url: string;
  platform: "x" | "web";
  snippet?: string;
  published_at?: string;
}

export interface DesearchResult {
  sources: DesearchSource[];
  signal: SubnetSignal;
}

interface RequestSpec {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

function withTimeout(
  timeoutMs: number,
  external?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown, maxLength = 400): string | undefined {
  return typeof value === "string" && value.length > 0
    ? value.slice(0, maxLength)
    : undefined;
}

function readUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function readDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function buildRequest(input: DesearchInput, baseUrl: string): RequestSpec {
  if (input.kind === "text") {
    return {
      url: `${baseUrl}/search`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: input.query, count: 5, highlights: true }),
    };
  }
  if (input.kind === "x") {
    const params = new URLSearchParams({
      query: input.query,
      count: "5",
      sort: "Top",
    });
    return { url: `${baseUrl}/twitter?${params.toString()}`, method: "GET" };
  }
  // Live spec exposes GET /web/extract; SPEC section 9.5 still lists POST /extract.
  const params = new URLSearchParams({ url: input.url, format: "text" });
  return { url: `${baseUrl}/web/extract?${params.toString()}`, method: "GET" };
}

async function readSources(
  input: DesearchInput,
  response: Response
): Promise<DesearchSource[]> {
  if (input.kind === "url") {
    const body = await response.text();
    const snippet = body.slice(0, 400);
    return [
      {
        title: "Extracted page",
        url: input.url,
        platform: "web",
        ...(snippet ? { snippet } : {}),
      },
    ];
  }

  const body: unknown = await response.json();

  if (input.kind === "x") {
    if (!Array.isArray(body)) return [];
    return body.flatMap((item) => {
      const record = asRecord(item);
      const url = readUrl(record?.url);
      if (!record || !url) return [];
      const content = readString(record.text);
      const source: DesearchSource = {
        title: content?.slice(0, 80) ?? "X post",
        url,
        platform: "x",
      };
      if (content) source.snippet = content;
      const published = readDate(record.created_at);
      if (published) source.published_at = published;
      return [source];
    });
  }

  const results = asRecord(body)?.results;
  if (!Array.isArray(results)) return [];
  return results.flatMap((item) => {
    const record = asRecord(item);
    const url = readUrl(record?.url);
    if (!record || !url) return [];
    const source: DesearchSource = {
      title: readString(record.title) ?? url,
      url,
      platform: "web",
    };
    const highlights = Array.isArray(record.highlights) ? record.highlights : [];
    const snippet = readString(highlights[0]);
    if (snippet) source.snippet = snippet;
    const published = readDate(record.published_date);
    if (published) source.published_at = published;
    return [source];
  });
}

export async function fetchEvidence(
  input: DesearchInput,
  config: DesearchConfig
): Promise<DesearchResult> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? Date.now;
  const startedAt = now();
  const { signal, cleanup } = withTimeout(
    config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    config.deadlineSignal
  );
  const request = buildRequest(input, config.baseUrl ?? DEFAULT_BASE_URL);

  try {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: { authorization: config.apiKey, ...request.headers },
      body: request.body,
      signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const sources = await readSources(input, response);
    return {
      sources,
      signal: {
        subnet: "SN22_DESEARCH",
        status: "ok",
        risk_score: null,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: config.costUsd ?? DEFAULT_COST_USD,
        summary: `Desearch ${input.kind}: ${sources.length} source(s)`,
      },
    };
  } catch (error) {
    return {
      sources: [],
      signal: {
        subnet: "SN22_DESEARCH",
        status: "timeout",
        risk_score: null,
        latency_ms: Math.max(0, Math.round(now() - startedAt)),
        cost_usd: 0,
        summary: `Desearch unavailable: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      },
    };
  } finally {
    cleanup();
  }
}
