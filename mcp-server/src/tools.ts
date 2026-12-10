// The MCP tools. Each one is a thin wrapper over one extension method; the
// extension enforces the "Hermes" tab group rule.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  APPROVAL_TIMEOUT_MS,
  DEFAULT_JS_TIMEOUT_MS,
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  Events,
  MAX_JS_TIMEOUT_MS,
  DEFAULT_READ_MAX_CHARS,
  HERMES_GROUP_TITLE,
  MAX_NAVIGATION_TIMEOUT_MS,
  MAX_READ_MAX_CHARS,
  MAX_WAIT_MS,
  Methods,
  type DialogInfo,
  type GetTextResult,
  type PingResult,
  type ReadPageResult,
  type ScreenshotResult,
  BROWSERS,
  BROWSER_LABELS,
  type BrowserName,
} from "@hermes-chrome-control/shared";
import { BridgeError, SocketBridge } from "./bridge.js";
import { BrowserRouter } from "./router.js";

/** Extra time the server waits beyond a navigation timeout for the reply itself. */
const REPLY_MARGIN_MS = 5_000;
const STATUS_TIMEOUT_MS = 5_000;
/** Actions may wait for the user to answer the site approval prompt first. */
const ACT_OPTIONS = { timeoutMs: APPROVAL_TIMEOUT_MS + 30_000 };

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
  /** Every browser's socket, or one bridge (taken as Chrome). */
  bridge: SocketBridge | BrowserRouter;
  serverVersion: string;
}

/**
 * Tracks JavaScript dialogs open in Hermes tabs (from the extension's
 * dialog events) so every tool result can mention them: a page is blocked
 * while one is open.
 */
export class DialogTracker {
  private readonly open = new Map<number, DialogInfo>();

  constructor(router: BrowserRouter) {
    router.onEvent((_browser, event, data) => {
      if (event === Events.DialogOpened) {
        const info = data as DialogInfo;
        if (typeof info?.tabId === "number") this.open.set(info.tabId, info);
      } else if (event === Events.DialogClosed) {
        const tabId = (data as { tabId?: unknown } | null)?.tabId;
        if (typeof tabId === "number") this.open.delete(tabId);
      }
    });
  }

  list(): DialogInfo[] {
    return [...this.open.values()];
  }

  /** The dialog tool handled one (its closed event may come later). */
  handled(tabId: number): void {
    this.open.delete(tabId);
  }

  /** Append a note about open dialogs to a tool result. */
  annotate(result: CallToolResult): CallToolResult {
    const open = this.list();
    if (open.length === 0) return result;
    const prompt = (d: DialogInfo) => (d.type === "prompt" ? ` (default text ${JSON.stringify(d.defaultPrompt ?? "")})` : "");
    const blocking = open.filter((d) => d.answered === undefined);
    const answered = open.filter((d) => d.answered !== undefined);
    const parts: string[] = [];
    if (blocking.length > 0) {
      const lines = blocking.map((d) => `A JavaScript ${d.type} is open in tab ${d.tabId}: ${JSON.stringify(d.message)}${prompt(d)}.`);
      parts.push(`${lines.join("\n")}\nThe page is blocked until you accept or dismiss it with the dialog tool.`);
    }
    for (const d of answered) {
      parts.push(
        `A JavaScript ${d.type} opened in tab ${d.tabId}: ${JSON.stringify(d.message)}${prompt(d)}. Firefox didn't ` +
          `block the page: it was ${d.answered}. Acknowledge it with the dialog tool (that also sets the answer for the next one).`,
      );
    }
    const note = parts.join("\n");
    return { ...result, content: [...result.content, { type: "text", text: note }] };
  }
}

const browserArg = z
  .enum(BROWSERS as unknown as [BrowserName, ...BrowserName[]])
  .optional()
  .describe(
    "Which browser to use. Default: the only connected one; with both connected, the one the user used last " +
      "(the result says which). Tab ids belong to one browser.",
  );

/** Tools that don't talk to a browser, or talk to all of them. */
const NO_BROWSER_ARG = new Set(["status", "wait"]);

/**
 * A server whose tools all take an optional `browser`, route through the
 * router for that browser, and report open dialogs and which browser was
 * picked by default.
 */
function withRouting(server: McpServer, router: BrowserRouter, dialogs: DialogTracker): McpServer {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop !== "registerTool") return Reflect.get(target, prop, receiver);
      return (
        name: string,
        config: { inputSchema?: Record<string, unknown> },
        callback: (...args: unknown[]) => Promise<CallToolResult>,
      ) => {
        if (NO_BROWSER_ARG.has(name)) {
          return register(name, config, async (...args: unknown[]) => dialogs.annotate(await callback(...args)));
        }
        const withArg = { ...config, inputSchema: { ...(config.inputSchema ?? {}), browser: browserArg } };
        return register(name, withArg, async (rawArgs: unknown, ...rest: unknown[]) => {
          const { browser, ...args } = (rawArgs ?? {}) as { browser?: BrowserName };
          const { value, notes } = await router.withCall(browser, () => callback(args, ...rest));
          const result = notes.length > 0 ? { ...value, content: [...value.content, ...notes.map((note) => ({ type: "text" as const, text: note }))] } : value;
          return dialogs.annotate(result);
        });
      };
    },
  });
}

export function registerTools(mcpServer: McpServer, context: ToolContext): void {
  const { serverVersion } = context;
  const bridge = context.bridge instanceof SocketBridge ? BrowserRouter.single(context.bridge) : context.bridge;
  const group = `"${HERMES_GROUP_TITLE}"`;
  const dialogs = new DialogTracker(bridge);
  const server = withRouting(mcpServer, bridge, dialogs);

  server.registerTool(
    "status",
    {
      description:
        "Check which browsers (Chrome, Firefox) have the Hermes extension connected. Returns connected, the " +
        "default browser and its extension version, socket path, inputMode (trusted in Chrome; in " +
        "Firefox trusted when it runs with --remote-debugging-port (WebDriver BiDi), else synthetic: DOM events " +
        "with isTrusted=false, which some apps ignore; inputNote says why) and allowAllSites: true when the user turned on " +
        "\"Allow all sites\", so actions never wait on a site approval prompt (blocked sites and password/card " +
        "fields are still refused; only the user can change it). `browsers` lists every browser.",
      inputSchema: {},
    },
    async () => {
      const entries = await Promise.all(
        bridge.browsers.map(async (browser) => {
          try {
            const pong = await bridge.requestTo<PingResult>(browser, Methods.Ping, undefined, { timeoutMs: STATUS_TIMEOUT_MS });
            return {
              browser,
              connected: true as const,
              extensionVersion: pong.version,
              inputMode: pong.inputMode ?? (browser === "firefox" ? "synthetic" : "trusted"),
              ...(pong.inputNote ? { inputNote: pong.inputNote } : {}),
              allowAllSites: pong.allowAllSites === true,
              socketPath: bridge.socketPath(browser),
            };
          } catch (err) {
            return {
              browser,
              connected: false as const,
              error: err instanceof Error ? err.message : String(err),
              socketPath: bridge.socketPath(browser),
            };
          }
        }),
      );
      const up = entries.filter((e) => e.connected);
      let primary = entries.find((e) => e.connected) ?? entries[0]!;
      let note: string | undefined;
      if (up.length > 1) {
        const pick = await bridge.pickDefault().catch(() => undefined);
        if (pick) {
          primary = entries.find((e) => e.browser === pick.browser) ?? primary;
          note = `Tools default to ${BROWSER_LABELS[pick.browser]}; pass browser: "chrome" or "firefox" to choose.`;
        }
      }
      const { browser: defaultBrowser, ...fields } = primary;
      const summary = {
        ...fields,
        ...(up.length === 0 && entries.length > 1 ? { error: "No browser connected: open Chrome or Firefox with the Hermes extension enabled" } : {}),
        connected: up.length > 0,
        defaultBrowser: up.length > 0 ? defaultBrowser : undefined,
        serverVersion,
        browsers: entries,
        ...(note ? { note } : {}),
      };
      return ok(summary);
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
  registerPageTools(server, bridge);
  registerScriptTools(server, bridge, dialogs);
}

function registerScriptTools(server: McpServer, bridge: BrowserRouter, dialogs: DialogTracker): void {
  server.registerTool(
    "js",
    {
      description:
        "Run JavaScript in a Hermes tab's page and return the value of its last expression as JSON (DOM nodes and " +
        "functions come back as a short description). Top-level await works; a returned promise is awaited. Needs " +
        "the user's approval for the site, like any action. Prefer read_page/find/click for normal interaction.",
      inputSchema: {
        code: z.string().min(1).describe('JavaScript, e.g. "document.title" or "[...document.links].length"'),
        tabId: inputTabId,
        timeoutMs: z
          .number()
          .int()
          .min(1)
          .max(MAX_JS_TIMEOUT_MS)
          .optional()
          .describe(`How long the script may run, in ms (default ${DEFAULT_JS_TIMEOUT_MS})`),
        max_chars: maxChars("output"),
      },
    },
    ({ max_chars, ...args }) =>
      call(() =>
        bridge.request(
          Methods.Evaluate,
          { ...args, ...(max_chars !== undefined ? { maxChars: max_chars } : {}) },
          ACT_OPTIONS,
        ),
      ),
  );

  server.registerTool(
    "dialog",
    {
      description:
        "Accept or dismiss the JavaScript alert/confirm/prompt open in a Hermes tab (tool results mention open " +
        "dialogs; the page is blocked until one is handled). For a prompt, text is entered before accepting. " +
        "Firefox: dialogs don't block and the page gets Cancel at once; call dialog before the step that opens " +
        "one to set the answer for the next dialog in that tab.",
      inputSchema: {
        action: z.enum(["accept", "dismiss"]).describe("accept = OK, dismiss = Cancel"),
        text: z.string().optional().describe("Text to enter in a prompt() before accepting"),
        tabId: inputTabId,
      },
    },
    async (args) => {
      const result = await call(async () => {
        const handled = await bridge.request<{ tabId: number }>(Methods.Dialog, args);
        dialogs.handled(handled.tabId);
        return handled;
      });
      return result;
    },
  );
}

const pageTabId = tabId.optional().describe("Tab to read; defaults to the active tab of the Hermes group");
const maxChars = (what: string) =>
  z
    .number()
    .int()
    .min(100)
    .max(MAX_READ_MAX_CHARS)
    .optional()
    .describe(`Truncate ${what} at this many characters (default ${DEFAULT_READ_MAX_CHARS})`);

function text(value: string): CallToolResult {
  return { content: [{ type: "text", text: value }] };
}

function registerPageTools(server: McpServer, bridge: BrowserRouter): void {
  server.registerTool(
    "read_page",
    {
      description:
        "Read a Hermes tab as an accessibility tree: one line per node with role, name, value and state " +
        '(focused, checked, disabled, ...). Controls and landmarks carry a ref like [e12]: pass it as ref to click, ' +
        "type, scroll, drag, mouse_move or form_input instead of guessing coordinates. Refs last until the page " +
        'navigates; then call read_page again. filter "interactive" lists only controls, landmarks and headings. ' +
        "Hidden and zero-size elements are left out; elements outside the viewport are marked offscreen.",
      inputSchema: {
        filter: z
          .enum(["interactive", "all"])
          .optional()
          .describe('"all" (default): the whole page, compacted; "interactive": controls, landmarks and headings'),
        max_chars: maxChars("the tree"),
        tabId: pageTabId,
      },
    },
    async ({ filter, max_chars, tabId }): Promise<CallToolResult> => {
      try {
        const page = await bridge.request<ReadPageResult>(Methods.ReadPage, { filter, maxChars: max_chars, tabId });
        const notes = [`tab ${page.tabId}`, `${page.refCount} refs`];
        if (page.framesNotExpanded) notes.push(`${page.framesNotExpanded} frame(s) not expanded`);
        return text(`Page: ${page.title}\nURL: ${page.url}\n(${notes.join(", ")})\n\n${page.tree}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "find",
    {
      description:
        "Search the tab's latest read_page snapshot by text (case-insensitive, matched against names and values) " +
        'and/or role (e.g. "button", "link", "textbox", "text"). Returns matching lines with their refs; a match ' +
        "without its own ref (such as text) reports the nearest enclosing ref as within.",
      inputSchema: {
        query: z.string().optional().describe("Text to look for"),
        role: z.string().optional().describe("Exact role to match"),
        limit: z.number().int().min(1).max(100).optional().describe("Most matches to return (default 20)"),
        tabId: pageTabId,
      },
    },
    (args) =>
      checked(args.query?.trim() || args.role?.trim() ? undefined : "pass a query, a role, or both", () =>
        bridge.request(Methods.Find, args),
      ),
  );

  server.registerTool(
    "get_text",
    {
      description:
        "Get the readable text of a Hermes tab: the main/article region when the page has one, else the whole body.",
      inputSchema: { max_chars: maxChars("the text"), tabId: pageTabId },
    },
    async ({ max_chars, tabId }): Promise<CallToolResult> => {
      try {
        const page = await bridge.request<GetTextResult>(Methods.GetText, { maxChars: max_chars, tabId });
        return text(`Page: ${page.title}\nURL: ${page.url}\n(tab ${page.tabId}, text of ${page.source})\n\n${page.text}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "form_input",
    {
      description:
        "Set a form control by ref, firing input and change events: a select's option (by value or label; an array " +
        "for multi-selects), a checkbox or radio (true/false), or the whole value of a text input or textarea.",
      inputSchema: {
        ref: z.string().regex(/^e\d+$/, 'a ref looks like "e12"').describe("Element ref from read_page or find"),
        value: z
          .union([z.string(), z.number(), z.boolean(), z.array(z.string())])
          .describe("Option value/label, true/false, or text"),
        tabId: inputTabId,
      },
    },
    (args) => call(() => bridge.request(Methods.FormInput, args, ACT_OPTIONS)),
  );
}

const coord = (what: string) =>
  z.number().optional().describe(`${what}, in pixels of the latest screenshot of the tab (or pass a ref instead)`);
const ref = (what = "Element", insteadOfCoords = true) =>
  z
    .string()
    .regex(/^e\d+$/, 'a ref looks like "e12"')
    .optional()
    .describe(`${what} ref from read_page or find (e.g. "e12")${insteadOfCoords ? ", instead of coordinates" : ""}`);
const inputTabId = tabId.optional().describe("Tab to act on; defaults to the active tab of the Hermes group");

/** A point needs x and y, or a ref, but not both. Returns the problem, if any. */
function targetError(args: { x?: number; y?: number; ref?: string }, what?: string): string | undefined {
  const name = (k: string) => (what ? `${what}${k[0]!.toUpperCase()}${k.slice(1)}` : k);
  const hasXY = args.x !== undefined || args.y !== undefined;
  if (args.ref !== undefined && hasXY) return `pass either ${name("x")}/${name("y")} or ${name("ref")}, not both`;
  if (args.ref === undefined && (args.x === undefined || args.y === undefined)) {
    return `pass ${name("x")} and ${name("y")} (screenshot pixels) or ${name("ref")} (from read_page)`;
  }
  return undefined;
}

function checked(problem: string | undefined, run: () => Promise<unknown>): Promise<CallToolResult> {
  if (problem) return Promise.resolve(fail(new Error(problem)));
  return call(run);
}

function registerInputTools(server: McpServer, bridge: BrowserRouter): void {
  const coordsNote =
    "Target either x/y, pixels of the latest screenshot of the tab (take one first; they are mapped to the page for " +
    "you), or ref, an element ref from read_page (scrolled into view, then its centre is used).";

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
      description: `Click a point or element in a Hermes tab. ${coordsNote} Returns the CSS-pixel point clicked.`,
      inputSchema: {
        x: coord("X"),
        y: coord("Y"),
        ref: ref(),
        button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button (default left)"),
        clickCount: z.number().int().min(1).max(3).optional().describe("2 = double click, 3 = triple click"),
        modifiers: z.string().optional().describe('Keys held during the click, e.g. "ctrl" or "shift+ctrl"'),
        tabId: inputTabId,
      },
    },
    (args) => checked(targetError(args), () => bridge.request(Methods.Click, args, ACT_OPTIONS)),
  );

  server.registerTool(
    "mouse_move",
    {
      description: `Move the mouse to a point or element in a Hermes tab (hover). ${coordsNote}`,
      inputSchema: { x: coord("X"), y: coord("Y"), ref: ref(), tabId: inputTabId },
    },
    (args) => checked(targetError(args), () => bridge.request(Methods.MouseMove, args, ACT_OPTIONS)),
  );

  server.registerTool(
    "drag",
    {
      description:
        "Press the left button at the start (fromX/fromY or fromRef), move to the end (toX/toY or toRef) in steps, " +
        `release. ${coordsNote}`,
      inputSchema: {
        fromX: coord("Start X"),
        fromY: coord("Start Y"),
        fromRef: ref("Start element"),
        toX: coord("End X"),
        toY: coord("End Y"),
        toRef: ref("End element"),
        steps: z.number().int().min(1).max(100).optional().describe("Intermediate mouse moves (default 10)"),
        tabId: inputTabId,
      },
    },
    (args) =>
      checked(
        targetError({ x: args.fromX, y: args.fromY, ref: args.fromRef }, "from") ??
          targetError({ x: args.toX, y: args.toY, ref: args.toRef }, "to"),
        () => bridge.request(Methods.Drag, args, ACT_OPTIONS),
      ),
  );

  server.registerTool(
    "scroll",
    {
      description:
        `Scroll with the mouse wheel at a point or element (scrolls whatever is under it). ${coordsNote} ` +
        "deltaY > 0 scrolls down, deltaX > 0 right, in CSS pixels.",
      inputSchema: {
        x: coord("X"),
        y: coord("Y"),
        ref: ref(),
        deltaX: z.number().optional().describe("Horizontal scroll amount in CSS px"),
        deltaY: z.number().optional().describe("Vertical scroll amount in CSS px"),
        tabId: inputTabId,
      },
    },
    (args) => checked(targetError(args), () => bridge.request(Methods.Scroll, args, ACT_OPTIONS)),
  );

  server.registerTool(
    "type",
    {
      description:
        "Type text into a Hermes tab: into the element ref (clicked first to focus it), or else into the focused " +
        "element. Use key for Enter, Tab and shortcuts; form_input replaces a field's whole value.",
      inputSchema: {
        text: z.string().min(1).describe("Text to insert"),
        ref: ref("Field to click and type into (optional):", false),
        tabId: inputTabId,
      },
    },
    (args) => call(() => bridge.request(Methods.Type, args, ACT_OPTIONS)),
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
    (args) => call(() => bridge.request(Methods.Key, args, ACT_OPTIONS)),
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
