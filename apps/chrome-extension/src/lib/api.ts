import {
  ErrorResponseSchema,
  VerdictCardSchema,
  type ErrorCode,
  type VerdictCard,
} from "@sigi/shared-types";
import {
  BYOK_STORAGE_KEY,
  CORE_API_BASE_URL,
  PUBLIC_DEMO_API_KEY,
} from "./constants.js";
import { buildVerifyRequest, validateVerifyInput } from "./request.js";
import type { VerifyInput } from "./types.js";

export type ClientErrorCode =
  | ErrorCode
  | "INVALID_INPUT"
  | "INVALID_RESPONSE"
  | "NETWORK_ERROR";

export class SigiApiError extends Error {
  readonly code: ClientErrorCode;
  readonly status: number | null;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: ClientErrorCode,
    message: string,
    status: number | null = null,
    retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "SigiApiError";
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const REQUEST_TIMEOUT_MS = 25_000;

/** BYOK key from `chrome.storage.local` when present, otherwise `public_demo`. */
export async function resolveApiKey(): Promise<string> {
  try {
    const stored = await chrome.storage.local.get(BYOK_STORAGE_KEY);
    const value = stored[BYOK_STORAGE_KEY];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  } catch (error) {
    console.warn("[sigi] could not read BYOK key, falling back to public demo", error);
  }
  return PUBLIC_DEMO_API_KEY;
}

export interface VerifyOptions {
  signal?: AbortSignal;
  /** Mode Privat TEE: text-only request; never falls back to public subnets. */
  privateModeTee?: boolean;
}

export async function verify(
  input: VerifyInput,
  options: VerifyOptions = {}
): Promise<VerdictCard> {
  const invalid = validateVerifyInput(input, options);
  if (invalid) throw new SigiApiError("INVALID_INPUT", invalid);

  const apiKey = await resolveApiKey();
  const body = buildVerifyRequest(input, options);
  const baseUrl = CORE_API_BASE_URL.replace(/\/+$/, "");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const abortFromCaller = () => controller.abort();
  options.signal?.addEventListener("abort", abortFromCaller, { once: true });

  try {
    const response = await fetch(`${baseUrl}/v1/verify`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-API-Key": apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const payload: unknown = await response.json().catch(() => null);

    if (!response.ok) {
      const parsedError = ErrorResponseSchema.safeParse(payload);
      if (parsedError.success) {
        const { code, message, retry_after_seconds } = parsedError.data.error;
        throw new SigiApiError(code, message, response.status, retry_after_seconds);
      }
      throw new SigiApiError(
        "NETWORK_ERROR",
        `Core API returned HTTP ${response.status}.`,
        response.status
      );
    }

    const parsedCard = VerdictCardSchema.safeParse(payload);
    if (!parsedCard.success) {
      throw new SigiApiError(
        "INVALID_RESPONSE",
        "Core API response did not match the Verdict Card schema.",
        response.status
      );
    }
    return parsedCard.data;
  } catch (error) {
    if (error instanceof SigiApiError) throw error;
    if (options.signal?.aborted) {
      throw new SigiApiError("NETWORK_ERROR", "Verification cancelled.");
    }
    if (controller.signal.aborted) {
      throw new SigiApiError(
        "NETWORK_ERROR",
        "Verification timed out. Please try again."
      );
    }
    throw new SigiApiError(
      "NETWORK_ERROR",
      "Could not reach the Sigi Core API. Check your connection and retry."
    );
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}
