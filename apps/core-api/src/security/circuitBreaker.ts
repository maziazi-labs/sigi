import type { SubnetId } from "@sigi/shared-types";

export type CircuitState = "closed" | "open" | "half_open";

export type FailureKind =
  | "timeout"
  | "server_error"
  | "rate_limited"
  | "other";

export const ALL_SUBNETS: readonly SubnetId[] = [
  "SN34_BITMIND",
  "SN22_DESEARCH",
  "SN23_TRISHOOL",
  "SN4_TARGON",
  "SN64_CHUTES",
];

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_COOLDOWN_MS = 60_000;

interface BreakerState {
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  probeInFlight: boolean;
}

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
}

/**
 * Per-subnet circuit breaker (SPEC 3.4):
 * closed -> open after 3 consecutive timeouts/5xx or a single HTTP 429;
 * open for 60s -> half_open with exactly one probe; probe success closes,
 * probe failure reopens for another 60s.
 */
export class CircuitBreakerRegistry {
  private readonly states = new Map<SubnetId, BreakerState>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold =
      options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    for (const subnet of ALL_SUBNETS) {
      this.states.set(subnet, {
        state: "closed",
        consecutiveFailures: 0,
        openedAtMs: null,
        probeInFlight: false,
      });
    }
  }

  private get(subnet: SubnetId): BreakerState {
    const state = this.states.get(subnet);
    if (!state) {
      throw new Error(`Unknown subnet: ${subnet}`);
    }
    return state;
  }

  private refresh(subnet: SubnetId): BreakerState {
    const state = this.get(subnet);
    if (
      state.state === "open" &&
      state.openedAtMs !== null &&
      this.now() - state.openedAtMs >= this.cooldownMs
    ) {
      state.state = "half_open";
      state.probeInFlight = false;
    }
    return state;
  }

  private open(subnet: SubnetId): void {
    const state = this.get(subnet);
    state.state = "open";
    state.openedAtMs = this.now();
    state.consecutiveFailures = 0;
    state.probeInFlight = false;
  }

  /** Reserve the right to call a subnet. Returns false for fail-fast paths. */
  acquire(subnet: SubnetId): boolean {
    const state = this.refresh(subnet);
    if (state.state === "closed") return true;
    if (state.state === "open") return false;
    if (state.probeInFlight) return false;
    state.probeInFlight = true;
    return true;
  }

  recordSuccess(subnet: SubnetId): void {
    const state = this.get(subnet);
    if (state.state === "half_open" || state.state === "closed") {
      state.state = "closed";
      state.consecutiveFailures = 0;
      state.openedAtMs = null;
      state.probeInFlight = false;
    }
  }

  recordFailure(subnet: SubnetId, kind: FailureKind = "other"): void {
    const state = this.get(subnet);

    // A single HTTP 429 trips the breaker immediately.
    if (kind === "rate_limited") {
      this.open(subnet);
      return;
    }

    if (kind !== "timeout" && kind !== "server_error") {
      return;
    }

    if (state.state === "half_open") {
      this.open(subnet);
      return;
    }

    if (state.state === "closed") {
      state.consecutiveFailures += 1;
      if (state.consecutiveFailures >= this.failureThreshold) {
        this.open(subnet);
      }
    }
    // Failures from stale in-flight calls while open are ignored.
  }

  recordTimeout(subnet: SubnetId): void {
    this.recordFailure(subnet, "timeout");
  }

  recordHttpStatus(subnet: SubnetId, status: number): void {
    if (status === 429) {
      this.recordFailure(subnet, "rate_limited");
      return;
    }
    if (status >= 500) {
      this.recordFailure(subnet, "server_error");
      return;
    }
    if (status < 500) {
      this.recordSuccess(subnet);
    }
  }

  getState(subnet: SubnetId): CircuitState {
    return this.refresh(subnet).state;
  }

  snapshot(): Record<SubnetId, CircuitState> {
    const result = {} as Record<SubnetId, CircuitState>;
    for (const subnet of ALL_SUBNETS) {
      result[subnet] = this.getState(subnet);
    }
    return result;
  }
}
