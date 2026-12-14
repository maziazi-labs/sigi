import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildHostPermissions,
  DEFAULT_API_ORIGIN,
  resolveApiOrigin,
} from "../src/lib/origin.js";

describe("resolveApiOrigin", () => {
  it("falls back to the default origin when nothing is configured", () => {
    expect(resolveApiOrigin({})).toBe(DEFAULT_API_ORIGIN);
  });

  it("ignores an empty or blank value", () => {
    expect(resolveApiOrigin({ VITE_SIGI_CORE_API_URL: "   " })).toBe(
      DEFAULT_API_ORIGIN
    );
  });

  it("reads the origin from the environment values", () => {
    expect(
      resolveApiOrigin({
        VITE_SIGI_CORE_API_URL: "https://staging.example.com",
      })
    ).toBe("https://staging.example.com");
  });

  it("strips a trailing slash so the origin and the path join cleanly", () => {
    expect(
      resolveApiOrigin({
        VITE_SIGI_CORE_API_URL: "https://staging.example.com/",
      })
    ).toBe("https://staging.example.com");
  });
});

describe("buildHostPermissions", () => {
  it("adds the resolved origin and keeps the checked-in permissions", () => {
    const permissions = buildHostPermissions(
      ["https://api.sigi.app/*"],
      "https://staging.example.com"
    );

    expect(permissions).toContain("https://staging.example.com/*");
    expect(permissions).toContain("https://api.sigi.app/*");
    expect(permissions).toContain("http://localhost:8787/*");
  });

  it("does not duplicate the default origin", () => {
    const permissions = buildHostPermissions(
      ["https://api.sigi.app/*"],
      DEFAULT_API_ORIGIN
    );

    expect(
      permissions.filter((entry) => entry === "https://api.sigi.app/*")
    ).toHaveLength(1);
  });
});

describe("the runtime constant and the manifest generator agree", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses the same origin for the runtime constant", async () => {
    vi.stubEnv("VITE_SIGI_CORE_API_URL", "https://staging.example.com");
    vi.resetModules();

    const { CORE_API_BASE_URL } = await import("../src/lib/constants.js");

    expect(CORE_API_BASE_URL).toBe(
      resolveApiOrigin({ VITE_SIGI_CORE_API_URL: "https://staging.example.com" })
    );
  });

  it("falls back to the default origin for both", async () => {
    vi.stubEnv("VITE_SIGI_CORE_API_URL", undefined);
    vi.resetModules();

    const { CORE_API_BASE_URL } = await import("../src/lib/constants.js");

    expect(CORE_API_BASE_URL).toBe(DEFAULT_API_ORIGIN);
  });
});
