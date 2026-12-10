#!/usr/bin/env node
// hermes-chrome-mcp: the MCP server Hermes starts over stdio. stdout carries
// MCP messages only; diagnostics go to stderr, which Hermes captures.
//
// Also the `hermes-chrome-control` command of a release install:
//   doctor     check the install and print fixes
//   --version  print the version
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { clientSockets } from "@hermes-chrome-control/shared/socket-path";
import { BrowserRouter } from "./router.js";
import { formatReport, runDoctor } from "./doctor.js";
import { SERVER_VERSION, createMcpServer } from "./server.js";

const USAGE = `hermes-chrome-control ${SERVER_VERSION}

Usage:
  hermes-chrome-control doctor     check the install (node, host manifests, socket, extension, Hermes) and print fixes
  hermes-chrome-control --version  print the version
  hermes-chrome-control            run the MCP server on stdio (Hermes starts it this way)
`;

async function doctor(): Promise<never> {
  const entry = process.argv[1] ? realpathSync(process.argv[1]) : "";
  const sockets = clientSockets();
  const checks = await runDoctor({
    platform: process.platform,
    home: homedir(),
    env: process.env,
    nodeVersion: process.version,
    nodePath: process.execPath,
    // Through the install's `current` symlink when there is one, so the fix survives updates.
    mcpEntry: entry.replace(/\/[^/]+\/mcp-server\.js$/, "/current/mcp-server.js"),
    socketPath: sockets.find((s) => s.browser === "chrome")?.path ?? sockets[0]?.path ?? "",
    sockets,
    installedVersion: SERVER_VERSION,
  });
  process.stdout.write(formatReport(checks) + "\n");
  process.exit(checks.some((c) => c.status === "fail") ? 1 : 0);
}

async function serve(): Promise<void> {
  const log = (...args: unknown[]) => console.error("[hermes-chrome-mcp]", ...args);

  // A stray console.log would corrupt the MCP stream.
  console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args);

  // One socket per browser (Chrome, Firefox); tools pick one per call.
  const bridge = new BrowserRouter({
    sockets: clientSockets(),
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
}

const command = process.argv[2];
switch (command) {
  case undefined:
    await serve();
    break;
  case "doctor":
    await doctor();
    break;
  case "--version":
  case "-v":
    process.stdout.write(`${SERVER_VERSION}\n`);
    break;
  case "--help":
  case "-h":
  case "help":
    process.stdout.write(USAGE);
    break;
  default:
    process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
    process.exit(2);
}
