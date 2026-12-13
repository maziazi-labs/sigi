import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_SINGLEFLIGHT_ENTRIES,
  Singleflight,
  singleflightKey,
} from "../src/singleflight.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("Singleflight (SPEC 3.3)", () => {
  it("coalesces five parallel requests into one subnet call", async () => {
    const flight = new Singleflight<{ status: string }>();
    const task = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { status: "SAFE" };
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, () => flight.run("hash:id", task))
    );

    expect(task).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.coalesced)).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(results.every((result) => result.value.status === "SAFE")).toBe(true);
    expect(flight.size).toBe(0);
  });

  it("clears the entry after completion so the next request is a leader", async () => {
    const flight = new Singleflight<number>();
    const task = vi.fn(async () => 1);

    expect((await flight.run("k", task)).coalesced).toBe(false);
    expect((await flight.run("k", task)).coalesced).toBe(false);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("clears the entry when the leader rejects, and followers reject too", async () => {
    const flight = new Singleflight<number>();
    const failing = () => Promise.reject(new Error("TEE down"));

    const settled = await Promise.allSettled([
      flight.run("k", failing),
      flight.run("k", failing),
    ]);

    expect(settled.every((entry) => entry.status === "rejected")).toBe(true);
    expect(flight.size).toBe(0);
    await expect(flight.run("k", async () => 7)).resolves.toEqual({
      value: 7,
      coalesced: false,
    });
  });

  it("bypass never joins or registers an in-flight entry", async () => {
    const flight = new Singleflight<string>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const leader = flight.run("k", async () => {
      await gate;
      return "leader";
    });
    await flush();

    const privateMode = vi.fn(async () => "private");
    const bypassed = await flight.run("k", privateMode, { bypass: true });

    expect(bypassed).toEqual({ value: "private", coalesced: false });
    expect(privateMode).toHaveBeenCalledTimes(1);
    expect(flight.size).toBe(1);

    release();
    expect((await leader).value).toBe("leader");
  });

  it("fails open at capacity instead of growing the map", async () => {
    const flight = new Singleflight<number>({ maxEntries: 2 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = ["a", "b"].map((key) =>
      flight.run(key, async () => {
        await gate;
        return 1;
      })
    );
    await flush();
    expect(flight.size).toBe(2);

    const overflow = vi.fn(async () => 3);
    await expect(flight.run("c", overflow)).resolves.toEqual({
      value: 3,
      coalesced: false,
    });
    expect(overflow).toHaveBeenCalledTimes(1);
    expect(flight.size).toBe(2);

    release();
    await Promise.all(pending);
    expect(flight.size).toBe(0);
  });

  it("keys cache lookups by content hash and language", () => {
    expect(singleflightKey("abc", "id")).toBe("abc:id");
    expect(singleflightKey("abc", "id")).not.toBe(singleflightKey("abc", "en"));
    expect(DEFAULT_MAX_SINGLEFLIGHT_ENTRIES).toBe(500);
  });
});
