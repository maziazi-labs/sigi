/**
 * MCP stdio server suite (issue #11).
 *
 * Two guarantees are checked here:
 *  1. the server exposes exactly the four public Sigi tools, and
 *  2. the entry-point guard recognises the process that owns the stdio
 *     transport even when it is started through an `npm`/`npx` bin shim.
 *
 * The suite follows the repository convention: a `vitest` file under
 * `apps/<app>/test/`, picked up by the root `pnpm test` script that CI runs.
 */
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { registerSigiTools } from "../src/tools.js";
import { isMainModule } from "../src/index.js";

/** Minimal JSON-RPC client over the linked in-memory transport pair. */
function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new McpServer(
    { name: "sigi", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );
  registerSigiTools(server);
  const pending = new Map<number, (msg: any) => void>();
  let nextId = 1;
  clientSide.onmessage = (msg: any) => {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  };
  const request = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      void clientSide.send({ jsonrpc: "2.0", id, method, params } as any);
    });

  return {
    start: async () => {
      await Promise.all([clientSide.start(), server.connect(serverSide)]);
    },
    listTools: () => request("tools/list"),
    close: () => clientSide.close(),
  };
}

describe("sigi MCP tools", () => {
  let client: ReturnType<typeof connect> | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  it("registers the four public tools", async () => {
    client = connect();
    await client.start();
    const res = await client.listTools();
    expect(
      res.result.tools.map((t: { name: string }) => t.name).sort()
    ).toEqual([
      "grounded_research",
      "private_verify",
      "verify_claim",
      "verify_image",
    ]);
  });
});

describe("sigi MCP entry point", () => {
  const entryPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const moduleUrl = pathToFileURL(entryPath).href;

  it("detects the entry point when invoked through a symlinked bin shim", () => {
    const dir = mkdtempSync(join(tmpdir(), "sigi-mcp-shim-"));
    try {
      const shim = join(dir, "sigi-mcp");
      symlinkSync(entryPath, shim);
      // The `npm`/`npx` bin shim starts the server through this symlink, so
      // the guard must resolve both sides before comparing them.
      expect(isMainModule(shim, moduleUrl)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not treat an unrelated script as the entry point", () => {
    expect(isMainModule(join(tmpdir(), "not-sigi-mcp"), moduleUrl)).toBe(false);
  });

  it("does not treat a missing argv[1] as the entry point", () => {
    expect(isMainModule(undefined, moduleUrl)).toBe(false);
  });
});
