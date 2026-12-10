// The MCP tools. Each one is a thin wrapper over one extension method; the
// extension enforces the "Hermes" tab group rule.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  HERMES_GROUP_TITLE,
  MAX_NAVIGATION_TIMEOUT_MS,
  Methods,
  type PingResult,
} from "@hermes-chrome-control/shared";
import { BridgeError, type SocketBridge } from "./bridge.js";

/** Extra time the server waits beyond a navigation timeout for the reply itself. */
const REPLY_MARGIN_MS = 5_000;
const STATUS_TIMEOUT_MS = 5_000;

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown): CallToolResult {
  const text =
    err instanceof BridgeError ? `${err.message} [${err.code}]` : err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text }], isError: true };
}

async function call(run: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await run());
  } catch (err) {
    return fail(err);
  }
}

function replyTimeout(timeoutMs: number | undefined): number {
  const wait = Math.min(timeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS, MAX_NAVIGATION_TIMEOUT_MS);
  return wait + REPLY_MARGIN_MS;
}

const tabId = z.number().int().describe("Tab id from tabs_list or tab_create");
const timeoutMs = z
  .number()
  .int()
  .positive()
  .max(MAX_NAVIGATION_TIMEOUT_MS)
  .optional()
  .describe(`How long to wait for the page to load, in ms (default ${DEFAULT_NAVIGATION_TIMEOUT_MS})`);

export interface ToolContext {
  bridge: SocketBridge;
  serverVersion: string;
}

export function registerTools(server: McpServer, { bridge, serverVersion }: ToolContext): void {
  const group = `"${HERMES_GROUP_TITLE}"`;

  server.registerTool(
    "status",
    {
      description:
        "Check whether the Chrome extension is connected. Returns connected, the extension version and the socket path.",
      inputSchema: {},
    },
    async () => {
      try {
        const pong = await bridge.request<PingResult>(Methods.Ping, undefined, { timeoutMs: STATUS_TIMEOUT_MS });
        return ok({ connected: true, extensionVersion: pong.version, serverVersion, socketPath: bridge.socketPath });
      } catch (err) {
        return ok({
          connected: false,
          error: err instanceof Error ? err.message : String(err),
          serverVersion,
          socketPath: bridge.socketPath,
        });
      }
    },
  );

  server.registerTool(
    "tabs_list",
    {
      description: `List the tabs in the ${group} tab group (the only tabs you can control): id, url, title, active.`,
      inputSchema: {},
    },
    () => call(() => bridge.request(Methods.TabsList)),
  );

  server.registerTool(
    "tab_create",
    {
      description: `Open a new tab in the ${group} tab group (created if missing), optionally at a URL, and wait for it to load.`,
      inputSchema: {
        url: z.string().optional().describe("URL to open (http, https, file or data). Omit for a new tab page."),
        timeoutMs,
      },
    },
    (args) => call(() => bridge.request(Methods.TabCreate, args, { timeoutMs: replyTimeout(args.timeoutMs) })),
  );

  server.registerTool(
    "tab_close",
    {
      description: `Close a tab in the ${group} tab group.`,
      inputSchema: { tabId },
    },
    (args) => call(() => bridge.request(Methods.TabClose, args)),
  );

  server.registerTool(
    "tab_select",
    {
      description: `Make a tab in the ${group} tab group the active tab and focus its window.`,
      inputSchema: { tabId },
    },
    (args) => call(() => bridge.request(Methods.TabSelect, args)),
  );

  server.registerTool(
    "navigate",
    {
      description:
        `Navigate a tab in the ${group} group to a URL, or go back, forward or reload, then wait for the page to load. ` +
        "Pass exactly one of url or action. Returns the tab and loaded=false if it was still loading at the timeout.",
      inputSchema: {
        url: z
          .string()
          .optional()
          .describe("URL to load (http, https or file; a bare host gets https://, localhost gets http://). For data: URLs use tab_create."),
        action: z.enum(["back", "forward", "reload"]).optional().describe("History action instead of a URL"),
        tabId: tabId.optional().describe("Tab to navigate; defaults to the active tab of the Hermes group"),
        timeoutMs,
      },
    },
    (args) => call(() => bridge.request(Methods.Navigate, args, { timeoutMs: replyTimeout(args.timeoutMs) })),
  );
}
