import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CORE_API_ORIGIN } from "@sigi/shared-types";
import {
  buildHostPermissions,
  DEFAULT_API_ORIGIN,
  resolveApiOrigin,
} from "../src/lib/origin.js";

describe("DEFAULT_API_ORIGIN", () => {
  it("is the single shared default exported by shared-types", () => {
    expect(DEFAULT_API_ORIGIN).toBe(DEFAULT_CORE_API_ORIGIN);
  });
});

describe("resolveApiOrigin", () => {
  it("falls back to the shared default origin when nothing is configured", () => {
    expect(resolveApiOrigin({})).toBe(DEFAULT_CORE_API_ORIGIN);
  });

  it("ignores an empty or blank value", () => {
    expect(resolveApiOrigin({ VITE_SIGI_CORE_API_URL: "   " })).toBe(
      DEFAULT_CORE_API_ORIGIN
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
      ["http://localhost:8787/*"],
      "https://staging.example.com"
    );

    expect(permissions).toContain("https://staging.example.com/*");
    expect(permissions).toContain("http://localhost:8787/*");
  });

  it("adds the shared default origin when the build uses no override", () => {
    const permissions = buildHostPermissions(
      ["http://localhost:8787/*"],
      DEFAULT_CORE_API_ORIGIN
    );

    expect(permissions).toContain(`${DEFAULT_CORE_API_ORIGIN}/*`);
    expect(
      permissions.filter(
        (entry) => entry === `${DEFAULT_CORE_API_ORIGIN}/*`
      )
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

describe("the release build", () => {
  const workflow = readFileSync(
    new URL("../../../.github/workflows/release-products.yml", import.meta.url),
    "utf8"
  );

  it("passes the repository origin variable to the extension build", () => {
    expect(workflow).toContain("vars.SIGI_CORE_API_ORIGIN");
    expect(workflow).toContain("VITE_SIGI_CORE_API_URL");
  });

  it("fails with a clear message when the origin variable is empty", () => {
    expect(workflow).toMatch(/SIGI_CORE_API_ORIGIN is empty/);
  });
});
