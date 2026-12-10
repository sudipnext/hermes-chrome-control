// Firefox end to end through the real MCP server (stdio), `browser: "firefox"`:
// ping, tabs in the "Hermes" group, navigate, screenshot, get_text, the
// approval prompt, the blocklist, Stop, and Chrome and Firefox connected at
// the same time. Page reading and input: firefox-input.test.ts.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestBrowser, chromeAvailable, mcpServerEntry, socketRequest } from "./harness.js";
import { TestFirefox, firefoxAvailable } from "./firefox.js";
import { decodePng } from "./png.js";

const PAGE = `<!doctype html><title>Fixture</title>
<main><h1>Hello from the fixture</h1><p>Some text for get_text.</p>
<button id="btn" onclick="window.clicks = (window.clicks || 0) + 1">Press</button></main>
<script>window.clicks = 0</script>`;

function textOf(r: CallToolResult): string {
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

describe.skipIf(!firefoxAvailable)("Firefox through the MCP server", () => {
  const firefox = new TestFirefox("mcp");
  let server: Server;
  let origin = "";
  let otherOrigin = "";
  let client: Client;
  let stderr = "";

  async function callRaw(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    return (await client.callTool({ name, arguments: { browser: "firefox", ...args } }, undefined, { timeout: 120_000 })) as CallToolResult;
  }
  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = await callRaw(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r)}\n${stderr}`);
    const first = r.content[0];
    return first?.type === "text" ? JSON.parse(first.text) : r;
  }
  async function callError(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const r = await callRaw(name, args);
    expect(r.isError, textOf(r)).toBe(true);
    return textOf(r);
  }
  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = await read().catch(() => undefined as T);
      if (ok(v)) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(PAGE.replace("Fixture", `Fixture ${req.url}`));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    otherOrigin = `http://localhost:${port}`;

    const install = firefox.install();
    expect(install.status, install.stderr).toBe(0);
    await firefox.launch();
    await firefox.waitForReady();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET_FIREFOX: firefox.socketPath, HERMES_CHROME_CONTROL_SOCKET_CHROME: `${firefox.socketPath}.none` },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (stderr += d));
    client = new Client({ name: "firefox-test", version: "0" });
    await client.connect(transport);
  }, 90_000);

  afterAll(async () => {
    await client?.close();
    await firefox.dispose();
    server?.close();
  });

  it("answers ping through the socket as Firefox, synthetic input", async () => {
    const reply = (await socketRequest(firefox.socketPath, { id: "p", method: "ping" })) as { result: Record<string, unknown> };
    expect(reply.result).toMatchObject({ pong: true, browser: "firefox", inputMode: "synthetic", allowAllSites: false });
  });

  it("status lists Firefox connected", async () => {
    const r = (await client.callTool({ name: "status", arguments: {} })) as CallToolResult;
    const status = JSON.parse(textOf(r));
    expect(status).toMatchObject({ connected: true, defaultBrowser: "firefox", inputMode: "synthetic" });
    expect(status.browsers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ browser: "firefox", connected: true }),
        expect.objectContaining({ browser: "chrome", connected: false }),
      ]),
    );
  });

  let tabId = 0;
  const pageUrl = () => `${origin}/page`;

  it("creates a tab in the Hermes group, lists it and navigates", async () => {
    expect((await call("tabs_list")).tabs).toEqual([]);
    const created = await call("tab_create", { url: pageUrl() });
    tabId = created.tab.id;
    expect(created).toMatchObject({ groupCreated: true, tab: { url: pageUrl() } });
    expect((await call("tabs_list")).tabs.map((t: { id: number }) => t.id)).toEqual([tabId]);
    const nav = await call("navigate", { tabId, url: `${origin}/second` });
    expect(nav.tab ?? nav).toMatchObject({ url: `${origin}/second` });
    await call("navigate", { tabId, action: "back" });
    expect((await call("tabs_list")).tabs[0].url).toBe(pageUrl());
  });

  it("refuses tabs outside the Hermes group", async () => {
    expect(await callError("tab_select", { tabId: 999_999 })).toMatch(/not in the "Hermes" tab group|no tab/);
  });

  it("takes a screenshot with Chrome's scale metadata", async () => {
    const r = await callRaw("screenshot", { tabId, format: "png" });
    expect(r.isError, textOf(r)).toBeFalsy();
    const image = r.content.find((c) => c.type === "image");
    expect(image?.type).toBe("image");
    expect(image).toMatchObject({ mimeType: "image/png" });
    const meta = JSON.parse(textOf({ content: r.content.filter((c) => c.type === "text") } as CallToolResult));
    const size = decodePng((image as { data: string }).data);
    expect(size.width).toBeGreaterThan(100);
    expect(meta).toMatchObject({ width: size.width, height: size.height });
    // Same metadata as Chrome: image px per CSS px, and the CSS viewport.
    expect(meta.scale).toBeGreaterThan(0);
    expect(meta.viewport.width * meta.scale).toBeCloseTo(size.width, -1);
    // The overlay is hidden during capture: no orange border in the corner.
    const [r0, g0, b0] = size.data.slice(0, 3);
    expect([r0, g0, b0]).toEqual([255, 255, 255]);
  });

  it("reads the page text", async () => {
    const r = await callRaw("get_text", { tabId });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(textOf(r)).toContain("Hello from the fixture");
  });

  it("asks before js on a new site; Allow once runs it", async () => {
    const running = callRaw("js", { tabId, code: "document.title" });
    const allow = await poll(() => firefox.bidi!.barButton(pageUrl(), "allow-once"), (b) => b !== undefined, "the approval prompt");
    await firefox.bidi!.click(pageUrl(), allow!);
    const r = await running;
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(textOf(r)).toContain("Fixture /page");
  });

  it("Deny refuses the action on another site", async () => {
    const url = `${otherOrigin}/deny`;
    const other = (await call("tab_create", { url })).tab.id;
    const running = callRaw("js", { tabId: other, code: "1" });
    const deny = await poll(() => firefox.bidi!.barButton(url, "deny"), (b) => b !== undefined, "the approval prompt");
    await firefox.bidi!.click(url, deny!);
    const r = await running;
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/denied Hermes access.*\[site_denied\]/s);
    await call("tab_close", { tabId: other });
  });

  it("refuses blocked sites", async () => {
    expect(await callError("navigate", { tabId, url: "https://www.paypal.com/signin" })).toMatch(/blocklist.*\[site_blocked\]/s);
    expect((await call("tabs_list")).tabs[0].url).toBe(pageUrl());
  });

  it("Stop cancels the running request and the bar goes away", async () => {
    // The page's origin is allowed (Allow once lasts until Stop): this js runs and hangs.
    const running = callRaw("js", { tabId, code: "new Promise((r) => setTimeout(r, 30000))" });
    const stop = await poll(() => firefox.bidi!.barButton(pageUrl(), "stop"), (b) => b !== undefined, "the Stop button");
    await new Promise((r) => setTimeout(r, 300));
    await firefox.bidi!.click(pageUrl(), stop!);
    const r = await running;
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/\[stopped_by_user\]/);
    await poll(() => firefox.bidi!.barButton(pageUrl(), "stop"), (b) => b === undefined, "the bar to go away");
    // Stop ended "Allow once": after the one-time stop report, the next action asks again.
    expect(textOf(await callRaw("js", { tabId, code: "1" }))).toMatch(/\[stopped_by_user\]/);
    const again = callRaw("js", { tabId, code: "1" });
    const deny = await poll(() => firefox.bidi!.barButton(pageUrl(), "deny"), (b) => b !== undefined, "a new approval prompt");
    await firefox.bidi!.click(pageUrl(), deny!);
    expect(textOf(await again)).toMatch(/\[site_denied\]/);
  });
});

describe.skipIf(!firefoxAvailable)("Firefox: the first status doesn't wait on a slow WebDriver BiDi check", () => {
  const firefox = new TestFirefox("slow-bidi");
  // Accepts the WebSocket handshake and then never answers, so the native
  // host's session.new waits out its full timeout.
  const silent = createServer();
  let client: Client;

  beforeAll(async () => {
    silent.on("upgrade", (req, socket) => {
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const port = (silent.address() as AddressInfo).port;
    expect(firefox.install().status).toBe(0);
    await firefox.launch({ env: { HERMES_CHROME_CONTROL_BIDI: `ws://127.0.0.1:${port}` } });
    // Not waitForReady: its pings would start the check, and status must be the first ping.
    const deadline = Date.now() + 30_000;
    while (!existsSync(firefox.socketPath)) {
      if (Date.now() > deadline) throw new Error(`no native host socket\n${firefox.output}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: {
        ...(process.env as Record<string, string>),
        HERMES_CHROME_CONTROL_SOCKET_FIREFOX: firefox.socketPath,
        HERMES_CHROME_CONTROL_SOCKET_CHROME: `${firefox.socketPath}.none`,
      },
    });
    client = new Client({ name: "slow-bidi-test", version: "0" });
    await client.connect(transport);
  }, 90_000);

  afterAll(async () => {
    await client?.close();
    await firefox.dispose();
    silent.closeAllConnections();
    silent.close();
  });

  const status = async () => JSON.parse(textOf((await client.callTool({ name: "status", arguments: {} })) as CallToolResult));

  it("answers connected at once, then reports the check's result", async () => {
    const started = Date.now();
    const first = await status();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(first).toMatchObject({ connected: true, inputMode: "synthetic" });
    expect(first.inputNote).toMatch(/checking for trusted input|no usable WebDriver BiDi endpoint/);
    const deadline = Date.now() + 15_000;
    for (;;) {
      const s = await status();
      if (/no usable WebDriver BiDi endpoint.*session\.new timed out/.test(s.inputNote ?? "")) break;
      if (Date.now() > deadline) throw new Error(`the check never reported: ${JSON.stringify(s)}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  });
});

describe.skipIf(!firefoxAvailable || !chromeAvailable)("Chrome and Firefox connected at the same time", () => {
  const firefox = new TestFirefox("both");
  const chrome = new TestBrowser("both");
  let client: Client;

  beforeAll(async () => {
    expect(firefox.install().status).toBe(0);
    expect(chrome.install().status).toBe(0);
    chrome.launch();
    await firefox.launch();
    await Promise.all([chrome.waitForReady(), firefox.waitForReady()]);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: {
        ...(process.env as Record<string, string>),
        HERMES_CHROME_CONTROL_SOCKET_CHROME: chrome.socketPath,
        HERMES_CHROME_CONTROL_SOCKET_FIREFOX: firefox.socketPath,
      },
    });
    client = new Client({ name: "both-test", version: "0" });
    await client.connect(transport);
  }, 90_000);

  afterAll(async () => {
    await client?.close();
    await Promise.all([chrome.dispose(), firefox.dispose()]);
  });

  it("status lists both; each browser gets its own tabs", async () => {
    const status = JSON.parse(textOf((await client.callTool({ name: "status", arguments: {} })) as CallToolResult));
    expect(status.browsers).toEqual([
      expect.objectContaining({ browser: "chrome", connected: true, inputMode: "trusted" }),
      expect.objectContaining({ browser: "firefox", connected: true, inputMode: "synthetic" }),
    ]);
    const ff = JSON.parse(
      textOf((await client.callTool({ name: "tab_create", arguments: { browser: "firefox", url: "about:blank" } })) as CallToolResult),
    );
    expect(ff.groupCreated).toBe(true);
    const listed = async (browser: string) =>
      JSON.parse(textOf((await client.callTool({ name: "tabs_list", arguments: { browser } })) as CallToolResult)).tabs;
    expect(await listed("firefox")).toHaveLength(1);
    expect(await listed("chrome")).toHaveLength(0);
    // No browser named: both are connected, so the result says which one was used.
    const r = (await client.callTool({ name: "tabs_list", arguments: {} })) as CallToolResult;
    expect(textOf(r)).toMatch(/Used (Chrome|Firefox): Chrome and Firefox are both connected/);
  });
});
