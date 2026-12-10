// The MCP tools. Each one is a thin wrapper over one extension method; the
// extension enforces the "Hermes" tab group rule.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  HERMES_GROUP_TITLE,
  MAX_NAVIGATION_TIMEOUT_MS,
  MAX_WAIT_MS,
  Methods,
  type PingResult,
  type ScreenshotResult,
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

  registerInputTools(server, bridge);
}

const coord = (what: string) => z.number().describe(`${what}, in pixels of the latest screenshot of the tab`);
const inputTabId = tabId.optional().describe("Tab to act on; defaults to the active tab of the Hermes group");

function registerInputTools(server: McpServer, bridge: SocketBridge): void {
  const coordsNote =
    "Coordinates are pixels of the latest screenshot of the tab (take one first); they are mapped to the page for you.";

  server.registerTool(
    "screenshot",
    {
      description:
        "Screenshot the visible part of a Hermes tab. The long side is at most 1568 px. Returns the image plus its " +
        "width, height, scale (image px per CSS px), CSS viewport size and devicePixelRatio. Use the image's pixel " +
        "coordinates for click, scroll, drag and mouse_move. Pass region (in those same coordinates) to get a " +
        "zoomed-in crop for reading detail; a region screenshot doesn't change the coordinates clicks use.",
      inputSchema: {
        tabId: inputTabId,
        format: z.enum(["jpeg", "png"]).optional().describe("Image format (default jpeg)"),
        quality: z.number().int().min(1).max(100).optional().describe("JPEG quality (default 80)"),
        region: z
          .object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })
          .optional()
          .describe("Crop rectangle in screenshot coordinates, rendered at up to device resolution"),
      },
    },
    async (args): Promise<CallToolResult> => {
      try {
        const shot = await bridge.request<ScreenshotResult>(Methods.Screenshot, args);
        const { data, ...meta } = shot;
        return {
          content: [
            { type: "image", data, mimeType: `image/${shot.format}` },
            { type: "text", text: JSON.stringify(meta) },
          ],
        };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "click",
    {
      description: `Click at a point in a Hermes tab. ${coordsNote} Returns the CSS-pixel point clicked.`,
      inputSchema: {
        x: coord("X"),
        y: coord("Y"),
        button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button (default left)"),
        clickCount: z.number().int().min(1).max(3).optional().describe("2 = double click, 3 = triple click"),
        modifiers: z.string().optional().describe('Keys held during the click, e.g. "ctrl" or "shift+ctrl"'),
        tabId: inputTabId,
      },
    },
    (args) => call(() => bridge.request(Methods.Click, args)),
  );

  server.registerTool(
    "mouse_move",
    {
      description: `Move the mouse to a point in a Hermes tab (hover). ${coordsNote}`,
      inputSchema: { x: coord("X"), y: coord("Y"), tabId: inputTabId },
    },
    (args) => call(() => bridge.request(Methods.MouseMove, args)),
  );

  server.registerTool(
    "drag",
    {
      description: `Press the left button at (fromX, fromY), move to (toX, toY) in steps, release. ${coordsNote}`,
      inputSchema: {
        fromX: coord("Start X"),
        fromY: coord("Start Y"),
        toX: coord("End X"),
        toY: coord("End Y"),
        steps: z.number().int().min(1).max(100).optional().describe("Intermediate mouse moves (default 10)"),
        tabId: inputTabId,
      },
    },
    (args) => call(() => bridge.request(Methods.Drag, args)),
  );

  server.registerTool(
    "scroll",
    {
      description:
        `Scroll with the mouse wheel at a point (scrolls whatever is under it). ${coordsNote} ` +
        "deltaY > 0 scrolls down, deltaX > 0 right, in CSS pixels.",
      inputSchema: {
        x: coord("X"),
        y: coord("Y"),
        deltaX: z.number().optional().describe("Horizontal scroll amount in CSS px"),
        deltaY: z.number().optional().describe("Vertical scroll amount in CSS px"),
        tabId: inputTabId,
      },
    },
    (args) => call(() => bridge.request(Methods.Scroll, args)),
  );

  server.registerTool(
    "type",
    {
      description: "Type text into the focused element of a Hermes tab (click the field first). Use key for Enter, Tab and shortcuts.",
      inputSchema: { text: z.string().min(1).describe("Text to insert"), tabId: inputTabId },
    },
    (args) => call(() => bridge.request(Methods.Type, args)),
  );

  server.registerTool(
    "key",
    {
      description:
        'Press keys in a Hermes tab. One or more combos separated by spaces, e.g. "Enter", "ctrl+a", "shift+Tab", ' +
        '"ctrl+a Delete". Modifiers: ctrl, shift, alt, meta (cmd). Named keys: Enter, Tab, Escape, Backspace, Delete, ' +
        "Space, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, F1-F12; or a single character.",
      inputSchema: { keys: z.string().min(1).describe("Key combos separated by spaces"), tabId: inputTabId },
    },
    (args) => call(() => bridge.request(Methods.Key, args)),
  );

  server.registerTool(
    "wait",
    {
      description: `Wait for a number of milliseconds (at most ${MAX_WAIT_MS}), e.g. for an animation or a page update.`,
      inputSchema: { ms: z.number().int().min(0).max(MAX_WAIT_MS).describe("Milliseconds to wait") },
    },
    async ({ ms }) => {
      await new Promise((r) => setTimeout(r, ms));
      return ok({ waited: ms });
    },
  );
}
