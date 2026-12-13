import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { registerSigiTools } from "../dist/tools.js";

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
    assert.deepEqual(
      res.result.tools.map((t: { name: string }) => t.name).sort(),
      ["grounded_research", "private_verify", "verify_claim", "verify_image"]
    );
  });
});
