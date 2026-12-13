/**
 * In-flight request coalescing (SPEC 3.3).
 *
 * A viral post hitting `core-api` inside a 6-14s window would otherwise
 * trigger one subnet call per request. Followers await the leader's Promise
 * and report `coalesced: true`, which the orchestrator maps to `cached: true`.
 * `private_mode_tee = true` requests bypass the map entirely.
 */

export const DEFAULT_MAX_SINGLEFLIGHT_ENTRIES = 500;

export interface SingleflightResult<T> {
  value: T;
  /** True when this caller joined an in-flight leader instead of starting work. */
  coalesced: boolean;
}

export interface SingleflightRunOptions {
  /** `private_mode_tee` requests pass `true` to skip the map (SPEC 3.3). */
  bypass?: boolean;
}

export function singleflightKey(contentHash: string, language: string): string {
  return `${contentHash}:${language}`;
}

export class Singleflight<T> {
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_SINGLEFLIGHT_ENTRIES;
  }

  get size(): number {
    return this.inFlight.size;
  }

  async run(
    key: string,
    task: () => Promise<T>,
    options: SingleflightRunOptions = {}
  ): Promise<SingleflightResult<T>> {
    if (options.bypass) {
      return { value: await task(), coalesced: false };
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return { value: await existing, coalesced: true };
    }

    // At capacity we fail open: run uncached rather than grow without bound.
    if (this.inFlight.size >= this.maxEntries) {
      return { value: await task(), coalesced: false };
    }

    const promise = task();
    this.inFlight.set(key, promise);
    try {
      return { value: await promise, coalesced: false };
    } finally {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    }
  }
}
