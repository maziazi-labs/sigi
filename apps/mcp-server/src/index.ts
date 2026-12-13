#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerSigiTools, resolveConfig } from "./tools.js";

export * from "./tools.js";

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = resolveConfig();
  serveStdio(
    () => {
      const server = new McpServer(
        { name: "sigi", version: "0.1.0" },
        { capabilities: { tools: {} } }
      );
      registerSigiTools(server, config);
      return server;
    },
    { onerror: (error) => console.error("[sigi-mcp]", error.message) }
  );
}
