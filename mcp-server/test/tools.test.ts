// Tool handlers end to end through the MCP SDK (client ⇄ in-memory transport
// ⇄ server ⇄ SocketBridge), with a fake native host on the other end of an
// in-process stream pair instead of the unix socket.
import { duplexPair, type Duplex } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorCodes, LineDecoder, encodeLine, isRequest, type Request } from "@hermes-chrome-control/shared";
import { BridgeError, NOT_CONNECTED_MESSAGE, SocketBridge } from "../src/bridge.js";
import { SERVER_VERSION, createMcpServer } from "../src/server.js";

type Reply = { result: unknown } | { error: { code: string; message: string } } | "never";

class FakeHost {
  /** Whether the "socket" accepts connections, as if the native host is up. */
  up = true;
  connects = 0;
  received: Request[] = [];
  reply: (req: Request) => Reply = (req) => ({ result: { echo: req.method } });
  private server: Duplex | null = null;

  connector = async (): Promise<Duplex> => {
    if (!this.up) throw new BridgeError(ErrorCodes.ExtensionDisconnected, NOT_CONNECTED_MESSAGE);
    this.connects++;
    const [client, server] = duplexPair();
    this.server = server;
    const decoder = new LineDecoder();
    server.on("data", (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) {
        if (!isRequest(message)) continue;
        this.received.push(message);
        const reply = this.reply(message);
        if (reply !== "never") server.write(encodeLine({ id: message.id, ...reply }));
      }
    });
    return client;
  };

  /** Send a raw message to the connected client. */
  send(message: unknown): void {
    this.server!.write(encodeLine(message));
  }

  /** Drop the connection, as when Chrome exits and the host goes away. */
  drop(): void {
    this.server?.end();
    this.server = null;
  }
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function setup(options: { requestTimeoutMs?: number } = {}) {
  const host = new FakeHost();
  const bridge = new SocketBridge({ socketPath: "/fake.sock", connect: host.connector, ...options });
  const server = createMcpServer(bridge);
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
    bridge.close();
  });
  const callTool = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { host, bridge, client, callTool };
}

function text(result: CallToolResult): string {
  const [first] = result.content;
  if (first?.type !== "text") throw new Error("expected text content");
  return first.text;
}

const json = (result: CallToolResult) => JSON.parse(text(result));

describe("MCP tools", () => {
  it("lists the tab and input tools", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "navigate",
        "status",
        "tab_close",
        "tab_create",
        "tab_select",
        "tabs_list",
        "screenshot",
        "click",
        "mouse_move",
        "drag",
        "scroll",
        "type",
        "key",
        "wait",
        "read_page",
        "find",
        "get_text",
        "form_input",
        "js",
        "dialog",
      ].sort(),
    );
    const navigate = tools.find((t) => t.name === "navigate")!;
    expect(Object.keys(navigate.inputSchema.properties ?? {}).sort()).toEqual(["action", "browser", "tabId", "timeoutMs", "url"]);
    // Every browser tool takes `browser`; status and wait don't.
    for (const tool of tools) {
      const has = Object.keys(tool.inputSchema.properties ?? {}).includes("browser");
      expect([tool.name, has]).toEqual([tool.name, !["status", "wait"].includes(tool.name)]);
    }
  });

  it("connects lazily, on the first tool call", async () => {
    const { host, callTool } = await setup();
    expect(host.connects).toBe(0);
    await callTool("tabs_list");
    await callTool("tabs_list");
    expect(host.connects).toBe(1);
  });

  it("maps each tool to its extension method and returns the result as JSON", async () => {
    const { host, callTool } = await setup();
    const tabs = [{ id: 7, url: "https://example.com/", title: "Example", active: true }];
    host.reply = (req) => ({ result: req.method === "tabs.list" ? { tabs } : { method: req.method, params: req.params } });

    const listed = await callTool("tabs_list");
    expect(listed.isError).toBeFalsy();
    expect(json(listed)).toEqual({ tabs });

    expect(json(await callTool("tab_create", { url: "data:text/html,hi" }))).toEqual({
      method: "tabs.create",
      params: { url: "data:text/html,hi" },
    });
    expect(json(await callTool("tab_close", { tabId: 7 }))).toEqual({ method: "tabs.close", params: { tabId: 7 } });
    expect(json(await callTool("tab_select", { tabId: 7 }))).toEqual({ method: "tabs.select", params: { tabId: 7 } });
    expect(json(await callTool("navigate", { action: "back", tabId: 7, timeoutMs: 500 }))).toEqual({
      method: "tabs.navigate",
      params: { action: "back", tabId: 7, timeoutMs: 500 },
    });
    expect(host.received.map((r) => r.method)).toEqual([
      "tabs.list",
      "tabs.create",
      "tabs.close",
      "tabs.select",
      "tabs.navigate",
    ]);
  });

  it("rejects bad arguments before they reach the extension", async () => {
    const { host, callTool } = await setup();
    const result = await callTool("tab_close", { tabId: "seven" });
    expect(result.isError).toBe(true);
    const nav = await callTool("navigate", { action: "sideways" });
    expect(nav.isError).toBe(true);
    expect(host.received).toEqual([]);
  });

  it("returns extension errors as tool errors with their code", async () => {
    const { host, callTool } = await setup();
    host.reply = () => ({ error: { code: "tab_not_allowed", message: 'tab 3 is not in the "Hermes" tab group' } });
    const result = await callTool("tab_close", { tabId: 3 });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('tab 3 is not in the "Hermes" tab group [tab_not_allowed]');
  });

  it("says the extension is not connected when the host is not running", async () => {
    const { host, callTool } = await setup();
    host.up = false;
    const result = await callTool("tabs_list");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(NOT_CONNECTED_MESSAGE);
  });

  it("reports status both ways", async () => {
    const { host, callTool } = await setup();
    host.up = false;
    expect(json(await callTool("status"))).toMatchObject({
      connected: false,
      error: NOT_CONNECTED_MESSAGE,
      socketPath: "/fake.sock",
    });
    host.up = true;
    host.reply = () => ({ result: { pong: true, version: "9.9.9" } });
    expect(json(await callTool("status"))).toMatchObject({
      connected: true,
      extensionVersion: "9.9.9",
      serverVersion: SERVER_VERSION,
      // An extension that predates the setting has it off.
      allowAllSites: false,
    });
    host.reply = () => ({ result: { pong: true, version: "9.9.9", allowAllSites: true } });
    expect(json(await callTool("status"))).toMatchObject({ connected: true, allowAllSites: true });
    expect(host.received.map((r) => r.method)).toEqual(["ping", "ping"]);
  });

  it("times out requests the extension never answers", async () => {
    const { host, callTool } = await setup({ requestTimeoutMs: 50 });
    host.reply = () => "never";
    const result = await callTool("tab_select", { tabId: 1 });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/no response to tabs.select .* within 50 ms \[timeout\]/);
  });

  it("fails in-flight requests when the socket drops, then reconnects", async () => {
    const { host, callTool, bridge } = await setup();
    host.reply = () => "never";
    const inflight = callTool("tabs_list");
    await new Promise((r) => setTimeout(r, 20));
    host.drop();
    const failed = await inflight;
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain("Chrome extension disconnected");
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.connected).toBe(false);

    host.reply = () => ({ result: { tabs: [] } });
    expect(json(await callTool("tabs_list"))).toEqual({ tabs: [] });
    expect(host.connects).toBe(2);
  });

  it("explains a busy rejection from the host", async () => {
    const { host, callTool } = await setup();
    host.reply = () => {
      host.send({ event: "error", data: { code: "busy", message: "another client is already connected" } });
      host.drop();
      return "never";
    };
    const result = await callTool("tabs_list");
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/another MCP client is already connected .*\[busy\]/);
  });

  it("ignores late responses to timed-out requests", async () => {
    const { host, callTool } = await setup({ requestTimeoutMs: 30 });
    let first: Request | undefined;
    host.reply = (req) => {
      if (!first) {
        first = req;
        return "never";
      }
      return { result: { second: true } };
    };
    expect((await callTool("tab_select", { tabId: 1 })).isError).toBe(true);
    host.send({ id: first!.id, result: { stale: true } });
    expect(json(await callTool("tab_select", { tabId: 2 }))).toEqual({ second: true });
  });

  it("returns a screenshot as image content plus its geometry", async () => {
    const { host, callTool } = await setup();
    host.reply = () => ({
      result: {
        tabId: 4,
        data: "QUJD",
        format: "png",
        width: 800,
        height: 600,
        scale: 1,
        viewport: { width: 800, height: 600 },
        devicePixelRatio: 1,
      },
    });
    const result = await callTool("screenshot", { format: "png", region: { x: 0, y: 0, width: 10, height: 10 } });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" });
    expect(JSON.parse(text({ ...result, content: [result.content[1]!] }))).toEqual({
      tabId: 4,
      format: "png",
      width: 800,
      height: 600,
      scale: 1,
      viewport: { width: 800, height: 600 },
      devicePixelRatio: 1,
    });
    expect(host.received[0]).toMatchObject({
      method: "page.screenshot",
      params: { format: "png", region: { x: 0, y: 0, width: 10, height: 10 } },
    });
  });

  it("forwards input tools to their extension methods", async () => {
    const { host, callTool } = await setup();
    host.reply = (req) => ({ result: { method: req.method } });
    await callTool("click", { x: 1, y: 2, button: "right", clickCount: 2 });
    await callTool("mouse_move", { x: 1, y: 2 });
    await callTool("drag", { fromX: 1, fromY: 2, toX: 3, toY: 4 });
    await callTool("scroll", { x: 1, y: 2, deltaY: 100 });
    await callTool("type", { text: "hi" });
    await callTool("key", { keys: "ctrl+a Enter", tabId: 9 });
    expect(host.received.map((r) => [r.method, r.params])).toEqual([
      ["input.click", { x: 1, y: 2, button: "right", clickCount: 2 }],
      ["input.mouseMove", { x: 1, y: 2 }],
      ["input.drag", { fromX: 1, fromY: 2, toX: 3, toY: 4 }],
      ["input.scroll", { x: 1, y: 2, deltaY: 100 }],
      ["input.type", { text: "hi" }],
      ["input.key", { keys: "ctrl+a Enter", tabId: 9 }],
    ]);
  });

  it("rejects bad input arguments before they reach the extension", async () => {
    const { host, callTool } = await setup();
    expect((await callTool("click", { x: 1 })).isError).toBe(true);
    expect((await callTool("click", { x: 1, y: 1, clickCount: 4 })).isError).toBe(true);
    expect((await callTool("type", { text: "" })).isError).toBe(true);
    expect((await callTool("wait", { ms: 10_001 })).isError).toBe(true);
    expect(host.received).toEqual([]);
  });

  it("accepts refs instead of coordinates and forwards them", async () => {
    const { host, callTool } = await setup();
    host.reply = (req) => ({ result: { method: req.method } });
    await callTool("click", { ref: "e3" });
    await callTool("mouse_move", { ref: "e4" });
    await callTool("drag", { fromRef: "e1", toX: 3, toY: 4 });
    await callTool("scroll", { ref: "e5", deltaY: 100 });
    await callTool("type", { text: "hi", ref: "e6" });
    await callTool("form_input", { ref: "e7", value: true });
    await callTool("form_input", { ref: "e8", value: ["a", "b"] });
    expect(host.received.map((r) => [r.method, r.params])).toEqual([
      ["input.click", { ref: "e3" }],
      ["input.mouseMove", { ref: "e4" }],
      ["input.drag", { fromRef: "e1", toX: 3, toY: 4 }],
      ["input.scroll", { ref: "e5", deltaY: 100 }],
      ["input.type", { text: "hi", ref: "e6" }],
      ["page.formInput", { ref: "e7", value: true }],
      ["page.formInput", { ref: "e8", value: ["a", "b"] }],
    ]);
  });

  it("rejects bad or ambiguous targets before they reach the extension", async () => {
    const { host, callTool } = await setup();
    const both = await callTool("click", { x: 1, y: 2, ref: "e1" });
    expect(both.isError).toBe(true);
    expect(text(both)).toMatch(/either x\/y or ref, not both/);
    expect(text(await callTool("click", {}))).toMatch(/pass x and y .* or ref/);
    expect(text(await callTool("drag", { fromRef: "e1", toX: 1 }))).toMatch(/pass toX and toY/);
    expect((await callTool("click", { ref: "button" })).isError).toBe(true);
    expect((await callTool("find", {})).isError).toBe(true);
    expect((await callTool("read_page", { max_chars: 5 })).isError).toBe(true);
    expect((await callTool("form_input", { ref: "e1" })).isError).toBe(true);
    expect(host.received).toEqual([]);
  });

  it("returns read_page and get_text as text with a header", async () => {
    const { host, callTool } = await setup();
    host.reply = (req) =>
      req.method === "page.read"
        ? {
            result: {
              tabId: 3,
              url: "https://example.com/",
              title: "Example",
              tree: '- RootWebArea "Example"\n  - button "Go" [e1]',
              refCount: 1,
              truncated: false,
              framesNotExpanded: 1,
            },
          }
        : {
            result: { tabId: 3, url: "https://example.com/", title: "Example", source: "main", text: "Hello", truncated: false },
          };
    const read = await callTool("read_page", { filter: "interactive", max_chars: 500 });
    expect(text(read)).toBe(
      'Page: Example\nURL: https://example.com/\n(tab 3, 1 refs, 1 frame(s) not expanded)\n\n- RootWebArea "Example"\n  - button "Go" [e1]',
    );
    expect(text(await callTool("get_text", {}))).toBe("Page: Example\nURL: https://example.com/\n(tab 3, text of main)\n\nHello");
    expect(host.received.map((r) => [r.method, r.params])).toEqual([
      ["page.read", { filter: "interactive", maxChars: 500 }],
      ["page.getText", {}],
    ]);
  });

  it("wait sleeps locally without the extension", async () => {
    const { host, callTool } = await setup();
    host.up = false;
    const started = Date.now();
    expect(json(await callTool("wait", { ms: 50 }))).toEqual({ waited: 50 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  });
});

describe("js and dialog tools", () => {
  it("forwards js with its options and dialog actions", async () => {
    const { host, callTool } = await setup();
    host.reply = (req) => ({ result: req.method === "page.dialog" ? { tabId: 4, action: "dismiss" } : { output: "2" } });
    await callTool("js", { code: "1 + 1", timeoutMs: 100, max_chars: 500, tabId: 4 });
    await callTool("dialog", { action: "dismiss", tabId: 4 });
    await callTool("dialog", { action: "accept", text: "yes" });
    expect(host.received.map((r) => [r.method, r.params])).toEqual([
      ["page.evaluate", { code: "1 + 1", timeoutMs: 100, maxChars: 500, tabId: 4 }],
      ["page.dialog", { action: "dismiss", tabId: 4 }],
      ["page.dialog", { action: "accept", text: "yes" }],
    ]);
  });

  it("rejects bad js and dialog arguments before they reach the extension", async () => {
    const { host, callTool } = await setup();
    expect((await callTool("js", { code: "" })).isError).toBe(true);
    expect((await callTool("js", { code: "1", timeoutMs: 30_001 })).isError).toBe(true);
    expect((await callTool("dialog", { action: "ok" })).isError).toBe(true);
    expect(host.received).toEqual([]);
  });

  it("mentions open dialogs in every tool result until one is handled or closed", async () => {
    const { host, callTool } = await setup();
    host.reply = (req) => ({ result: req.method === "page.dialog" ? { tabId: 3 } : { ok: true } });
    await callTool("tabs_list");
    host.send({ event: "dialog.opened", data: { tabId: 3, type: "confirm", message: "Sure?", url: "https://x/" } });
    await new Promise((r) => setTimeout(r, 10));
    const listed = await callTool("tabs_list");
    expect(listed.content).toHaveLength(2);
    expect((listed.content[1] as { text: string }).text).toMatch(
      /JavaScript confirm is open in tab 3: "Sure\?"\.\nThe page is blocked until you accept or dismiss it with the dialog tool/,
    );
    const handled = await callTool("dialog", { action: "accept", tabId: 3 });
    expect(handled.content).toHaveLength(1);
    host.send({ event: "dialog.opened", data: { tabId: 5, type: "alert", message: "x", url: "https://x/" } });
    host.send({ event: "dialog.closed", data: { tabId: 5 } });
    await new Promise((r) => setTimeout(r, 10));
    expect((await callTool("tabs_list")).content).toHaveLength(1);
  });
});
