#!/usr/bin/env node
import { SIGI_MCP_TOOLS } from "./tools.js";

export function listRegisteredTools(): string[] {
  return Object.keys(SIGI_MCP_TOOLS);
}

if (process.argv.includes("--list-tools")) {
  console.log(JSON.stringify(listRegisteredTools()));
}
