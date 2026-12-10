import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SocketBridge } from "./bridge.js";
import { registerTools } from "./tools.js";
import pkg from "../package.json" with { type: "json" };

export const SERVER_NAME = "hermes-chrome-control";
export const SERVER_VERSION: string = pkg.version;

/** An MCP server with every browser tool registered, talking through `bridge`. */
export function createMcpServer(bridge: SocketBridge): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Controls the user\'s Chrome through the Hermes extension. Only tabs in the "Hermes" tab group are visible ' +
        "and controllable: start with tab_create, then navigate. Call status if tools report the extension is not connected.",
    },
  );
  registerTools(server, { bridge, serverVersion: SERVER_VERSION });
  return server;
}
