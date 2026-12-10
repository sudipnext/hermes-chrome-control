#!/usr/bin/env node
// hermes-chrome-mcp: the MCP server Hermes starts over stdio. stdout carries
// MCP messages only; diagnostics go to stderr, which Hermes captures.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultSocketPath } from "@hermes-chrome-control/shared/socket-path";
import { SocketBridge } from "./bridge.js";
import { createMcpServer } from "./server.js";

const log = (...args: unknown[]) => console.error("[hermes-chrome-mcp]", ...args);

// A stray console.log would corrupt the MCP stream.
console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args);

const bridge = new SocketBridge({
  socketPath: defaultSocketPath(),
  log: process.env.HERMES_CHROME_MCP_DEBUG ? log : undefined,
});
const server = createMcpServer(bridge);
const transport = new StdioServerTransport();

let exiting = false;
const shutdown = (reason: string) => {
  if (exiting) return;
  exiting = true;
  if (process.env.HERMES_CHROME_MCP_DEBUG) log("exiting:", reason);
  bridge.close();
  void server.close().finally(() => process.exit(0));
};

transport.onclose = () => shutdown("transport closed");
process.stdin.once("end", () => shutdown("stdin closed"));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => shutdown(signal));

await server.connect(transport);
