import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EXTENSION_ROOT,
  REPO_ROOT,
  buildExtensionBundle,
  buildSharedTypes,
} from "./extension.js";

/** The five subnets the Core API spends upstream calls on. */
export type E2eSubnetId =
  | "SN34_BITMIND"
  | "SN22_DESEARCH"
  | "SN23_TRISHOOL"
  | "SN4_TARGON"
  | "SN64_CHUTES";

/**
 * The public demo key the extension ships when no BYOK key is stored.
 *
 * The Core API only accepts the key it was configured with, so the live Core
 * API is started with exactly this value.
 */
export const PUBLIC_DEMO_API_KEY = "sigi-public-demo-key";

/** The path prefix every subnet stub is mounted under. */
const SUBNET_PREFIXES: Record<string, E2eSubnetId> = {
  "/bitmind": "SN34_BITMIND",
  "/desearch": "SN22_DESEARCH",
  "/trishool": "SN23_TRISHOOL",
  "/targon": "SN4_TARGON",
  "/chutes": "SN64_CHUTES",
};

/**
 * The risk the evidence evaluator reports.
 *
 * Together with the Trishool risk below it decides the consensus of the
 * standard path: `0.55 * 0.62 + 0.45 * 0.35 = 0.4985`, so the verdict is
 * `SUSPICIOUS` with a trust score of 50.
 */
const EVIDENCE_RISK = 0.62;
/** The risk the scam guard reports for the text under test. */
const GUARD_RISK = 0.35;
/** The risk the TEE reports inside the private mode path. */
const TEE_RISK = 0.42;

const CHUTES_VERDICT = {
  evidence_risk: EVIDENCE_RISK,
  headline: "The evidence matches an earlier source",
  reasons: [
    "The quoted wording appears in an older post.",
    "The earliest mention predates the quoted event.",
    "No independent source confirms the claim.",
  ],
};

const TEE_VERDICT = {
  risk_score: TEE_RISK,
  headline: "The claim repeats a known scam pattern",
  reasons: [
    "The message asks for an upfront payment.",
    "The urgency wording matches a known scam template.",
    "The account behind it was created days ago.",
  ],
};

/** A counter per subnet: how many upstream calls the Core API really made. */
export type SubnetCounters = Record<E2eSubnetId, number>;

function emptyCounters(): SubnetCounters {
  return {
    SN34_BITMIND: 0,
    SN22_DESEARCH: 0,
    SN23_TRISHOOL: 0,
    SN4_TARGON: 0,
    SN64_CHUTES: 0,
  };
}

function json(body: unknown): { contentType: string; body: string } {
  return {
    contentType: "application/json",
    body: JSON.stringify(body),
  };
}

/**
 * The answer of one subnet stub.
 *
 * The shapes are the ones the real adapters parse, so the Core API runs its
 * production code path — only the network hop is replaced.
 */
function stubAnswer(
  subnet: E2eSubnetId,
  pathname: string
): { status: number; contentType: string; body: string } {
  switch (subnet) {
    case "SN34_BITMIND":
      return { status: 200, ...json({ isAI: false, confidence: 0.12 }) };
    case "SN22_DESEARCH":
      if (pathname.endsWith("/search")) {
        return {
          status: 200,
          ...json({
            results: [
              {
                url: "https://news.example.com/original",
                title: "Original post",
                highlights: ["The claim was first posted here."],
                published_date: "2026-12-01T00:00:00.000Z",
              },
            ],
          }),
        };
      }
      if (pathname.endsWith("/web/extract")) {
        return {
          status: 200,
          contentType: "text/plain; charset=utf-8",
          body: "The extracted page repeats the claim verbatim.",
        };
      }
      return { status: 200, ...json([]) };
    case "SN23_TRISHOOL":
      return { status: 200, ...json({ score: GUARD_RISK }) };
    case "SN4_TARGON":
      return {
        status: 200,
        ...json({
          choices: [{ message: { content: JSON.stringify(TEE_VERDICT) } }],
          usage: { total_tokens: 96 },
        }),
      };
    case "SN64_CHUTES":
      return {
        status: 200,
        ...json({
          choices: [{ message: { content: JSON.stringify(CHUTES_VERDICT) } }],
          usage: { total_tokens: 128 },
        }),
      };
  }
}

/** Starts the HTTP server that stands in for the five subnets. */
async function startSubnetStub(): Promise<{
  server: Server;
  baseUrl: string;
  counters: SubnetCounters;
}> {
  const counters = emptyCounters();

  const server = createServer((request, response) => {
    // The body is drained but not inspected: the stubs answer from the
    // request path alone.
    request.resume();

    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const prefix = Object.keys(SUBNET_PREFIXES).find((candidate) =>
      url.pathname.startsWith(`${candidate}/`)
    );
    if (!prefix) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "unknown subnet stub path" }));
      return;
    }

    const subnet = SUBNET_PREFIXES[prefix];
    counters[subnet] += 1;

    const answer = stubAnswer(subnet, url.pathname);
    response.writeHead(answer.status, { "content-type": answer.contentType });
    response.end(answer.body);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the subnet stub did not report a port");
  }

  return { server, baseUrl: `http://127.0.0.1:${address.port}`, counters };
}

/** Reserves a free TCP port for the Core API. */
async function findFreePort(): Promise<number> {
  const probe = createSocketServer();
  await new Promise<void>((resolve) => {
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  if (address === null || typeof address === "string") {
    throw new Error("could not reserve a port for the Core API");
  }
  const { port } = address;
  await new Promise<void>((resolve) => {
    probe.close(() => resolve());
  });
  return port;
}

/** Waits for the Core API to answer its health probe. */
async function waitForHealth(
  baseUrl: string,
  child: ChildProcess,
  logs: () => string
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `the Core API exited with code ${child.exitCode}:\n${logs()}`
      );
    }
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // The server is not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the Core API did not become healthy:\n${logs()}`);
}

export interface LiveStack {
  /** The origin the extension bundle is built against. */
  coreApiUrl: string;
  /** The origin the subnet stubs are reachable at. */
  subnetStubUrl: string;
  /** How many upstream calls every subnet received so far. */
  counters(): SubnetCounters;
  /** Stops the Core API, the stub and removes the temporary SQLite file. */
  stop(): Promise<void>;
}

/**
 * Starts everything the live mode needs: the five subnet stubs, a real Core
 * API that spends real upstream calls through them, and the MV3 bundle built
 * against that Core API.
 *
 * The Core API runs from its compiled output — the same entry point the
 * production image starts — so the suite exercises the shipped code path and
 * not a test double of it.
 */
export async function startLiveStack(): Promise<LiveStack> {
  // The Core API runs from its compiled output, so the packages it imports
  // have to exist before the process is spawned — otherwise a checkout that
  // was never built cannot start the live mode at all.
  buildSharedTypes();
  execFileSync("pnpm", ["--filter", "@sigi/core-api", "build"], {
    cwd: EXTENSION_ROOT,
    stdio: "pipe",
  });

  const stub = await startSubnetStub();
  const tempDir = mkdtempSync(join(tmpdir(), "sigi-live-core-"));
  const port = await findFreePort();
  const coreApiUrl = `http://127.0.0.1:${port}`;

  let output = "";
  const child = spawn(process.execPath, ["apps/core-api/dist/server.js"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      SQLITE_PATH: join(tempDir, "sigi.db"),
      TRUSTED_PROXY_HOPS: "0",
      SIGI_MAINTENANCE_MODE: "false",
      INTERNAL_BOT_API_KEY: "e2e-internal-bot-key",
      PUBLIC_DEMO_API_KEY,
      JUDGE_BYOK_API_KEYS: "",
      BITMIND_API_KEY: "e2e-bitmind-key",
      BITMIND_BASE_URL: `${stub.baseUrl}/bitmind`,
      DESEARCH_API_KEY: "e2e-desearch-key",
      DESEARCH_BASE_URL: `${stub.baseUrl}/desearch`,
      TRISHOOL_API_KEY: "e2e-trishool-key",
      TRISHOOL_BASE_URL: `${stub.baseUrl}/trishool`,
      TARGON_API_KEY: "e2e-targon-key",
      TARGON_BASE_URL: `${stub.baseUrl}/targon`,
      TARGON_MODEL_ID: "e2e-targon-model",
      CHUTES_API_KEY: "e2e-chutes-key",
      CHUTES_BASE_URL: `${stub.baseUrl}/chutes`,
      CHUTES_MODEL_ID: "e2e-chutes-model",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });

  const logs = () => output;

  // An interrupted test run must not leave the Core API behind. The handlers
  // are declared before `stop` uses them, so the cleanup never runs into a
  // binding that is not initialised yet.
  const onExit = () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  const onSignal = () => {
    if (child.exitCode === null) child.kill("SIGTERM");
  };

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;

    process.off("exit", onExit);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);

    if (child.exitCode === null) {
      // The listener is attached before the signal, so a Core API that dies
      // right away cannot leave the wait hanging.
      const exited = new Promise<boolean>((resolve) => {
        child.once("exit", () => resolve(true));
      });
      child.kill("SIGTERM");
      const finished = await Promise.race([
        exited,
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 5_000);
        }),
      ]);
      if (!finished) child.kill("SIGKILL");
    }

    // The Core API is gone, so its keep-alive connections are closed too and
    // the server can shut down instead of waiting for them.
    stub.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      stub.server.close(() => resolve());
    });
    rmSync(tempDir, { recursive: true, force: true });
  };

  process.once("exit", onExit);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await waitForHealth(coreApiUrl, child, logs);

    // The bundle has to call the Core API that is actually running, so the
    // build happens after the Core API reported its port.
    buildExtensionBundle({
      VITE_SIGI_CORE_API_URL: coreApiUrl,
      VITE_SIGI_PUBLIC_DEMO_KEY: PUBLIC_DEMO_API_KEY,
    });
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    coreApiUrl,
    subnetStubUrl: stub.baseUrl,
    counters: () => ({ ...stub.counters }),
    stop,
  };
}
