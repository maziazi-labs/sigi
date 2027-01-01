/**
 * Global daily cap configuration (issue #87).
 *
 * A daily cap of `0` used to be dropped silently, so the subnet kept its
 * default budget instead of being blocked. The suite pins the new contract:
 *
 *   - `0` is honoured and means "this subnet may not spend at all": the
 *     request answers `429 GLOBAL_DAILY_CAP_REACHED` and not a single upstream
 *     call is made;
 *   - a negative or non-integer cap fails loudly when the configuration is
 *     loaded, instead of silently falling back to the default;
 *   - an unset or empty variable keeps the default cap.
 *
 * The integration part drives the real HTTP path against a local mock of the
 * five subnets, so it never touches the public internet.
 */

import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { SqliteStore } from "../src/db/sqlite.js";
import {
  Orchestrator,
  loadAdapterConfigs,
} from "../src/orchestrator.js";
import { createApp, type Runtime } from "../src/server.js";
import { loadAuthConfig } from "../src/security/auth.js";
import { CircuitBreakerRegistry } from "../src/security/circuitBreaker.js";
import {
  DailyCapConfigError,
  DEFAULT_DAILY_CAPS,
  loadDailyCaps,
} from "../src/security/rateLimit.js";

const REQUEST_ID = "11111111-2222-4333-8444-555555555555";
const PUBLIC_API_KEY = "public-key";

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

// ---------------------------------------------------------------- mock server

type SubnetName = "bitmind" | "desearch" | "chutes" | "trishool" | "targon";

interface Route {
  subnet: SubnetName;
  path: string;
  fixture: string;
  operation: string;
}

const ROUTES: readonly Route[] = [
  {
    subnet: "bitmind",
    path: "/bitmind/detect-image",
    fixture: "bitmind",
    operation: "detect_image",
  },
  {
    subnet: "desearch",
    path: "/desearch/search",
    fixture: "desearch",
    operation: "search",
  },
  {
    subnet: "desearch",
    path: "/desearch/web/extract",
    fixture: "desearch",
    operation: "extract",
  },
  {
    subnet: "desearch",
    path: "/desearch/twitter",
    fixture: "desearch",
    operation: "twitter",
  },
  {
    subnet: "chutes",
    path: "/chutes/v1/chat/completions",
    fixture: "chutes",
    operation: "chat_completions",
  },
  {
    subnet: "trishool",
    path: "/trishool/v1/chat/completions",
    fixture: "trishool",
    operation: "guard",
  },
  {
    subnet: "targon",
    path: "/targon/v1/chat/completions",
    fixture: "targon",
    operation: "chat_completions",
  },
];

interface FixtureFile {
  operations: Record<
    string,
    {
      scenarios: Record<
        string,
        { http_status?: number; headers?: Record<string, string>; body?: unknown }
      >;
    }
  >;
}

const FIXTURES = new Map<string, FixtureFile>();

function fixtureFor(name: string): FixtureFile {
  const cached = FIXTURES.get(name);
  if (cached) return cached;
  const parsed = JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")
  ) as FixtureFile;
  FIXTURES.set(name, parsed);
  return parsed;
}

interface MockServer {
  baseUrl: string;
  calls: (subnet: SubnetName) => number;
  reset: () => void;
  close: () => Promise<void>;
}

async function startMockServer(): Promise<MockServer> {
  const counts = new Map<SubnetName, number>();

  const server: Server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "";
    const route = ROUTES.find((candidate) => candidate.path === pathname);
    req.resume();
    req.on("end", () => {
      if (!route) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: `no mock route for ${pathname}` }));
        return;
      }
      counts.set(route.subnet, (counts.get(route.subnet) ?? 0) + 1);
      const scenario =
        fixtureFor(route.fixture).operations[route.operation]?.scenarios?.ok;
      const body = scenario?.body;
      const isText = typeof body === "string";
      res.writeHead(scenario?.http_status ?? 200, {
        "content-type": isText
          ? "text/plain; charset=utf-8"
          : "application/json; charset=utf-8",
      });
      res.end(isText ? String(body) : JSON.stringify(body ?? {}));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock server did not bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls: (subnet) => counts.get(subnet) ?? 0,
    reset: () => counts.clear(),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

// ------------------------------------------------------------------ test rig

/**
 * Builds the runtime the way the server does, but without the explicit
 * `globalGuard`: the guard then reads the caps from the environment through
 * `loadDailyCaps()`, which is the path issue #87 is about.
 */
function buildRuntime(store: SqliteStore, mock: MockServer): Runtime {
  const env = {
    BITMIND_API_KEY: "bitmind-key",
    DESEARCH_API_KEY: "desearch-key",
    CHUTES_API_KEY: "chutes-key",
    CHUTES_MODEL_ID: "chutes-model",
    TRISHOOL_API_KEY: "trishool-key",
    TARGON_API_KEY: "targon-key",
    TARGON_MODEL_ID: "targon-model",
    BITMIND_BASE_URL: `${mock.baseUrl}/bitmind`,
    DESEARCH_BASE_URL: `${mock.baseUrl}/desearch`,
    CHUTES_BASE_URL: `${mock.baseUrl}/chutes`,
    TRISHOOL_BASE_URL: `${mock.baseUrl}/trishool`,
    TARGON_BASE_URL: `${mock.baseUrl}/targon`,
    INTERNAL_BOT_API_KEY: "internal-key",
    PUBLIC_DEMO_API_KEY: PUBLIC_API_KEY,
  };

  const now = () => new Date();
  const breakers = new CircuitBreakerRegistry();
  const orchestrator = new Orchestrator({
    store,
    adapters: loadAdapterConfigs(env),
    breakers,
    now,
  });

  return {
    store,
    orchestrator,
    authConfig: loadAuthConfig(env),
    breakers,
    startedAt: Date.now(),
    now,
  };
}

function verify(
  app: ReturnType<typeof createApp>,
  body: Record<string, unknown>
): Promise<Response> {
  return app.request("/v1/verify", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": PUBLIC_API_KEY,
    },
    body: JSON.stringify({
      request_id: REQUEST_ID,
      surface: "chrome_extension",
      ...body,
    }),
  });
}

const textBody = {
  content_type: "text",
  payload: { text: "Transfer 1 BTC to this wallet right now" },
};

const imageBody = {
  content_type: "image",
  payload: {
    media_base64: JPEG_BYTES.toString("base64"),
    mime_type: "image/jpeg",
  },
};

describe("global daily cap configuration (issue #87)", () => {
  describe("loadDailyCaps", () => {
    it("keeps the default cap when the variable is unset or empty", () => {
      expect(loadDailyCaps({})).toEqual(DEFAULT_DAILY_CAPS);
      expect(loadDailyCaps({ BITMIND_DAILY_CAP: "" })).toEqual(
        DEFAULT_DAILY_CAPS
      );
      expect(loadDailyCaps({ BITMIND_DAILY_CAP: "   " })).toEqual(
        DEFAULT_DAILY_CAPS
      );
    });

    it("accepts a positive cap", () => {
      const caps = loadDailyCaps({ BITMIND_DAILY_CAP: "7" });
      expect(caps.SN34_BITMIND).toBe(7);
      expect(caps.SN22_DESEARCH).toBe(DEFAULT_DAILY_CAPS.SN22_DESEARCH);
    });

    it("accepts 0 as a cap that blocks the subnet spend", () => {
      const caps = loadDailyCaps({ BITMIND_DAILY_CAP: "0" });
      expect(caps.SN34_BITMIND).toBe(0);
      expect(caps.SN22_DESEARCH).toBe(DEFAULT_DAILY_CAPS.SN22_DESEARCH);
    });

    it("fails loudly on a negative cap", () => {
      expect(() => loadDailyCaps({ BITMIND_DAILY_CAP: "-5" })).toThrow(
        DailyCapConfigError
      );
      expect(() => loadDailyCaps({ BITMIND_DAILY_CAP: "-5" })).toThrow(
        /BITMIND_DAILY_CAP/
      );
      expect(() => loadDailyCaps({ DESEARCH_DAILY_CAP: "-1" })).toThrow(
        DailyCapConfigError
      );
    });

    it("fails loudly on a non-integer cap", () => {
      expect(() => loadDailyCaps({ BITMIND_DAILY_CAP: "abc" })).toThrow(
        DailyCapConfigError
      );
      expect(() => loadDailyCaps({ BITMIND_DAILY_CAP: "1.5" })).toThrow(
        DailyCapConfigError
      );
      expect(() => loadDailyCaps({ CHUTES_DAILY_CAP: "25abc" })).toThrow(
        DailyCapConfigError
      );
    });
  });

  describe("runtime", () => {
    let mock: MockServer;
    let dir: string;
    let store: SqliteStore;
    let previousCap: string | undefined;

    beforeAll(async () => {
      mock = await startMockServer();
    });

    afterAll(async () => {
      await mock.close();
    });

    beforeEach(() => {
      previousCap = process.env.BITMIND_DAILY_CAP;
      mock.reset();
      dir = mkdtempSync(join(tmpdir(), "sigi-daily-cap-"));
      store = new SqliteStore({
        path: join(dir, "sigi.db"),
        pruneIntervalMs: 60_000,
      });
    });

    afterEach(() => {
      if (previousCap === undefined) {
        delete process.env.BITMIND_DAILY_CAP;
      } else {
        process.env.BITMIND_DAILY_CAP = previousCap;
      }
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("refuses to build the runtime when a cap is invalid", () => {
      process.env.BITMIND_DAILY_CAP = "-5";
      expect(() => buildRuntime(store, mock)).toThrow(DailyCapConfigError);

      process.env.BITMIND_DAILY_CAP = "abc";
      expect(() => buildRuntime(store, mock)).toThrow(DailyCapConfigError);
    });

    it("answers 429 GLOBAL_DAILY_CAP_REACHED and spends nothing when the cap is 0", async () => {
      process.env.BITMIND_DAILY_CAP = "0";
      const app = createApp(() => buildRuntime(store, mock));

      const response = await verify(app, imageBody);

      expect(response.status).toBe(429);
      const body = await response.json();
      expect(body.error.code).toBe("GLOBAL_DAILY_CAP_REACHED");
      expect(body.error.message).toContain("SN34_BITMIND");
      // No subnet call leaves the Core API: the cap is checked before the
      // first upstream request.
      expect(mock.calls("bitmind")).toBe(0);
      expect(mock.calls("desearch")).toBe(0);
      expect(mock.calls("chutes")).toBe(0);
    });

    it("keeps the other subnets available when one cap is 0", async () => {
      process.env.BITMIND_DAILY_CAP = "0";
      const app = createApp(() => buildRuntime(store, mock));

      // A text request never needs the image subnet, so it is served.
      const response = await verify(app, textBody);

      expect(response.status).toBe(200);
      expect(mock.calls("desearch")).toBeGreaterThan(0);
    });
  });
});
