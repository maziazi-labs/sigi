#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerSigiTools, resolveConfig } from "./tools.js";

export * from "./tools.js";

/**
 * True when this module is the process entry point.
 *
 * Both sides are resolved through `realpathSync`, because the `npm`/`npx`
 * bin shim runs `dist/index.js` through a symlink and macOS rewrites `/tmp`
 * to `/private/tmp`. A plain string comparison of `process.argv[1]` and
 * `import.meta.url` therefore fails exactly when the server is started the
 * way `npx -y @sigi/mcp` starts it, and the server would exit silently
 * without ever serving stdio.
 */
export function isMainModule(
  entry: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url
): boolean {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMainModule()) {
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
