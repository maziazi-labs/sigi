import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Agent, request } from "undici";

/** Hard media cap from SPEC 3.4: 10 MB enforced by streaming byte counting. */
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
/** Maximum number of redirect hops followed per image fetch. */
export const MAX_REDIRECTS = 3;
/** Connection / header timeout per hop (SPEC 3.4). */
export const FETCH_TIMEOUT_MS = 5_000;

export class SsrfBlockedError extends Error {
  readonly code = "SSRF_BLOCKED";
  readonly status = 403;

  constructor(message = "Target URL resolves to a blocked address") {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export class MediaTooLargeError extends Error {
  readonly code = "MEDIA_TOO_LARGE";
  readonly status = 413;

  constructor(maxBytes = MAX_MEDIA_BYTES) {
    super(`Media exceeds the ${maxBytes} byte limit`);
    this.name = "MediaTooLargeError";
  }
}

export class UnsupportedMediaTypeError extends Error {
  readonly code = "UNSUPPORTED_MEDIA_TYPE";
  readonly status = 415;

  constructor(message = "Media is not a supported JPEG, PNG, or WebP image") {
    super(message);
    this.name = "UnsupportedMediaTypeError";
  }
}

/**
 * Raised when the media could not be fetched: the upstream refused the
 * request, the answer was not an image, or the transfer timed out.
 *
 * The status is `422 Unprocessable Entity`: the request itself is
 * well-formed, but the media it points at cannot be processed, so the client
 * has to supply another source. A `5xx` would tell the caller that the server
 * is broken, which is exactly the confusion issue #88 removes.
 */
export class MediaFetchError extends Error {
  readonly code = "MEDIA_FETCH_FAILED";
  readonly status = 422;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MediaFetchError";
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

const IPV4_BLOCKLIST: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local + cloud metadata 169.254.169.254
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
];

const IPV6_BLOCKLIST: ReadonlyArray<readonly [string, number]> = [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96], // IPv4-mapped
  ["64:ff9b::", 96], // NAT64
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
];

function stripBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]")
    ? value.slice(1, -1)
    : value;
}

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

export function parseIpv6(ip: string): bigint | null {
  let address = stripBrackets(ip.trim());
  const zoneIndex = address.indexOf("%");
  if (zoneIndex >= 0) address = address.slice(0, zoneIndex);
  if (!address.includes(":")) return null;

  if (address.includes(".")) {
    const lastColon = address.lastIndexOf(":");
    const embedded = ipv4ToNumber(address.slice(lastColon + 1));
    if (embedded === null) return null;
    const high = (embedded >>> 16).toString(16);
    const low = (embedded & 0xffff).toString(16);
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 && missing < 0) return null;
  const groups =
    halves.length === 2
      ? [...head, ...Array<string>(missing).fill("0"), ...tail]
      : head;
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

function ipv4InRange(value: number, network: string, prefix: number): boolean {
  const base = ipv4ToNumber(network);
  if (base === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((value & mask) >>> 0) === ((base & mask) >>> 0);
}

function ipv6InRange(value: bigint, network: string, prefix: number): boolean {
  const base = parseIpv6(network);
  if (base === null) return false;
  const full = (1n << 128n) - 1n;
  const mask = prefix === 0 ? 0n : (full << BigInt(128 - prefix)) & full;
  return (value & mask) === (base & mask);
}

/** True when the literal IP is private, loopback, link-local, or otherwise bogon. */
export function isBlockedIp(ip: string): boolean {
  const candidate = stripBrackets(ip.trim());
  const version = isIP(candidate);

  if (version === 4) {
    const value = ipv4ToNumber(candidate);
    if (value === null) return true;
    return IPV4_BLOCKLIST.some(([network, prefix]) =>
      ipv4InRange(value, network, prefix)
    );
  }

  if (version === 6) {
    const value = parseIpv6(candidate);
    if (value === null) return true;
    return IPV6_BLOCKLIST.some(([network, prefix]) =>
      ipv6InRange(value, network, prefix)
    );
  }

  return true;
}

export function assertPublicIp(ip: string): void {
  if (isBlockedIp(ip)) {
    throw new SsrfBlockedError(`Blocked address: ${ip}`);
  }
}

/** Only `http:` and `https:` URLs are allowed for any outbound fetch. */
export function assertHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfBlockedError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfBlockedError(`Blocked URL scheme: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new SsrfBlockedError("URL credentials are not allowed");
  }
  return url;
}

export function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function assertLiteralHostAllowed(url: URL): void {
  const hostname = stripBrackets(url.hostname);
  if (isIP(hostname) !== 0) {
    assertPublicIp(hostname);
  }
}

/** Scheme guard plus literal-IP guard applied before every redirect hop. */
export function assertSafeFetchUrl(raw: string): URL {
  const url = assertHttpUrl(raw);
  assertLiteralHostAllowed(url);
  return url;
}

const resolveHost: HostResolver = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family,
  }));
};

/**
 * Wrap a resolver so every answer is validated before any socket is opened.
 * This is what makes the DNS lookup IP-pinned and resistant to DNS rebinding.
 */
export function createValidatingLookup(base: HostResolver = resolveHost): HostResolver {
  return async (hostname) => {
    const addresses = await base(hostname);
    if (addresses.length === 0) {
      throw new SsrfBlockedError(`No DNS records for ${hostname}`);
    }
    for (const entry of addresses) {
      assertPublicIp(entry.address);
    }
    return addresses;
  };
}

export const safeLookup: HostResolver = createValidatingLookup();

/** Adapt a `HostResolver` to the `net.LookupFunction` consumed by undici. */
export function createPinnedLookup(resolver: HostResolver): LookupFunction {
  return (hostname, options, callback) => {
    resolver(hostname)
      .then((addresses) => {
        const family = options?.family;
        const filtered =
          family === 4 || family === 6
            ? addresses.filter((entry) => entry.family === family)
            : addresses;
        if (filtered.length === 0) {
          callback(
            new SsrfBlockedError(`No usable address family for ${hostname}`),
            ""
          );
          return;
        }
        if (options?.all) {
          callback(null, filtered);
        } else {
          callback(null, filtered[0].address, filtered[0].family);
        }
      })
      .catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)), "");
      });
  };
}

export type ImageMimeType = "image/jpeg" | "image/png" | "image/webp";

/** Magic-byte sniffing; the declared Content-Type is never trusted. */
export function detectImageMime(bytes: Uint8Array): ImageMimeType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return "image/webp";
  }
  return null;
}

export function assertImageMagicBytes(
  bytes: Uint8Array,
  declaredMimeType?: string
): ImageMimeType {
  const detected = detectImageMime(bytes);
  if (!detected) {
    throw new UnsupportedMediaTypeError();
  }
  if (declaredMimeType && declaredMimeType.toLowerCase() !== detected) {
    throw new UnsupportedMediaTypeError(
      `Declared ${declaredMimeType} does not match detected ${detected}`
    );
  }
  return detected;
}

export interface FetchImageOptions {
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  /** Resolver used per hop. Must validate addresses; defaults to `safeLookup`. */
  resolver?: HostResolver;
  signal?: AbortSignal;
}

export interface FetchedImage {
  bytes: Buffer;
  mimeType: ImageMimeType;
  finalUrl: string;
  redirects: number;
}

function headerValue(
  value: string | string[] | undefined
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Walks the `cause` chain of an error and returns the first typed cause. */
function findTypedCause<T extends Error>(
  error: unknown,
  type: new (...args: never[]) => T
): T | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof type) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Maps a transport failure of the media fetch onto the typed
 * `MEDIA_FETCH_FAILED` error.
 *
 * Without this, a refused upstream or a timeout escapes as an untyped
 * exception and the Core API answers the generic `500 INTERNAL_ERROR`
 * (issue #88). The errors the fetch raises on purpose keep their own type,
 * so an SSRF block stays a `403 SSRF_BLOCKED`.
 */
function toMediaFetchError(error: unknown): Error {
  if (
    error instanceof MediaFetchError ||
    error instanceof SsrfBlockedError ||
    error instanceof MediaTooLargeError ||
    error instanceof UnsupportedMediaTypeError
  ) {
    return error;
  }
  const blocked = findTypedCause(error, SsrfBlockedError);
  if (blocked) return blocked;
  const message = error instanceof Error ? error.message : String(error);
  // The original failure stays in the `cause`, so the root error is not lost
  // for whoever inspects it.
  return new MediaFetchError(`Media fetch failed: ${message}`, { cause: error });
}

/**
 * Fetch an image with an IP-pinned DNS lookup applied on every redirect hop,
 * a 3-redirect ceiling, a streaming byte cap, and magic-byte verification.
 */
export async function fetchImageSafely(
  rawUrl: string,
  options: FetchImageOptions = {}
): Promise<FetchedImage> {
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const resolver = options.resolver ?? safeLookup;

  let url = assertSafeFetchUrl(rawUrl);
  let redirects = 0;

  const dispatcher = new Agent({
    connect: {
      lookup: createPinnedLookup(resolver),
      timeout: timeoutMs,
    },
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });

  try {
    for (;;) {
      const response = await request(url, {
        dispatcher,
        method: "GET",
        headers: {
          accept: "image/jpeg,image/png,image/webp",
        },
        signal: options.signal,
      });

      const status = response.statusCode;

      if (status >= 300 && status < 400) {
        const location = headerValue(response.headers.location);
        await response.body.dump();
        if (!location) {
          throw new SsrfBlockedError("Redirect response without Location");
        }
        if (redirects >= maxRedirects) {
          throw new SsrfBlockedError(
            `Exceeded the ${maxRedirects} redirect limit`
          );
        }
        redirects += 1;
        url = assertSafeFetchUrl(new URL(location, url).href);
        continue;
      }

      if (status < 200 || status >= 300) {
        await response.body.dump();
        throw new MediaFetchError(`Upstream returned HTTP ${status}`);
      }

      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of response.body) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > maxBytes) {
          response.body.destroy();
          throw new MediaTooLargeError(maxBytes);
        }
        chunks.push(buffer);
      }

      const bytes = Buffer.concat(chunks);
      const mimeType = assertImageMagicBytes(bytes);

      return {
        bytes,
        mimeType,
        finalUrl: url.href,
        redirects,
      };
    }
  } catch (error) {
    throw toMediaFetchError(error);
  } finally {
    await dispatcher.close();
  }
}
