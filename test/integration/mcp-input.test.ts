// Screenshots and input end to end: MCP client -> mcp-server -> native host ->
// extension -> chrome.debugger, against a local HTTP page in headless Chrome
// for Testing. The window is 1000x700 CSS px at devicePixelRatio 2, so
// screenshots are downscaled (2000 device px -> 1568) and every click goes
// through the full coordinate mapping. Page state is checked with
// Runtime.evaluate over a separate DevTools connection.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";

const PAGE = `<!doctype html>
<title>Input test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #btn { position: absolute; left: 20px; top: 20px; width: 120px; height: 40px; }
  #f { position: absolute; left: 20px; top: 80px; }
  #inp { width: 200px; height: 30px; }
  #scroller { position: absolute; left: 20px; top: 140px; width: 200px; height: 100px; overflow: auto; }
  #scroller div { height: 1000px; }
  #drag { position: absolute; left: 300px; top: 20px; width: 50px; height: 50px; background: red; }
</style>
<button id="btn">Press</button>
<form id="f"><input id="inp" autocomplete="off"></form>
<div id="scroller"><div>tall</div></div>
<div id="drag"></div>
<script>
  window.state = { clicks: 0, dblclicks: 0, contextmenus: 0, submitted: null, keys: [], drag: null };
  window.view = { width: innerWidth, height: innerHeight, resizes: 0 };
  addEventListener("resize", () => view.resizes++);
  btn.addEventListener("click", () => state.clicks++);
  btn.addEventListener("dblclick", () => state.dblclicks++);
  btn.addEventListener("contextmenu", (e) => { e.preventDefault(); state.contextmenus++; });
  f.addEventListener("submit", (e) => { e.preventDefault(); state.submitted = inp.value; });
  inp.addEventListener("keydown", (e) => state.keys.push((e.ctrlKey ? "ctrl+" : "") + e.key));
  let start = null;
  drag.addEventListener("mousedown", (e) => {
    start = { x: e.clientX, y: e.clientY, left: drag.offsetLeft, top: drag.offsetTop };
  });
  addEventListener("mousemove", (e) => {
    if (!start) return;
    drag.style.left = start.left + e.clientX - start.x + "px";
    drag.style.top = start.top + e.clientY - start.y + "px";
  });
  addEventListener("mouseup", () => {
    if (start) state.drag = { left: drag.offsetLeft, top: drag.offsetTop };
    start = null;
  });
</script>`;

interface Meta {
  tabId: number;
  format: string;
  width: number;
  height: number;
  scale: number;
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  region?: unknown;
}

describe.skipIf(!chromeAvailable)("screenshots and input against Chrome", () => {
  const browser = new TestBrowser("input");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let pageUrl: string;
  let serverStderr = "";
  let tabId: number;
  let scale: number;

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  }

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await callRaw(name, args);
    const first = result.content[0];
    const text = first?.type === "text" ? first.text : "";
    if (result.isError) throw new Error(`${name} failed: ${text}\nserver stderr:\n${serverStderr}`);
    return JSON.parse(text);
  }

  async function screenshot(args: Record<string, unknown> = {}): Promise<{ data: string; mimeType: string; meta: Meta }> {
    const result = await callRaw("screenshot", args);
    const [image, text] = result.content;
    if (result.isError || image?.type !== "image" || text?.type !== "text") {
      throw new Error(`screenshot failed: ${JSON.stringify(result.content).slice(0, 500)}`);
    }
    return { data: image.data, mimeType: image.mimeType, meta: JSON.parse(text.text) };
  }

  const page = <T = any>(expression: string) => cdp.evaluate<T>(pageUrl, expression);

  /** Centre of an element, in screenshot pixels. */
  async function centre(selector: string): Promise<{ x: number; y: number }> {
    const r = await page<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    return { x: Math.round(r.x * scale), y: Math.round(r.y * scale) };
  }

  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const value = await read();
      if (ok(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(50);
    }
  }

  beforeAll(async () => {
    http = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    pageUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/input.html`;

    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=1000,700", "--force-device-scale-factor=2", "--remote-debugging-port=0"]);
    await browser.waitForSocket();
    cdp = await CdpClient.connect(browser.profileDir);
    await cdp.approveSites([new URL(pageUrl).origin]);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);

    tabId = (await call("tab_create", { url: pageUrl })).tab.id;
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("takes a downscaled viewport screenshot with the geometry to map it back", async () => {
    const { data, mimeType, meta } = await screenshot({ tabId });
    scale = meta.scale;
    expect(mimeType).toBe("image/jpeg");
    expect(Buffer.from(data, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    const viewport = await page<{ w: number; h: number; dpr: number }>(
      "({ w: document.documentElement.clientWidth, h: document.documentElement.clientHeight, dpr: devicePixelRatio })",
    );
    expect(viewport.dpr).toBe(2);
    expect(meta).toMatchObject({ tabId, format: "jpeg", devicePixelRatio: 2 });
    // CDP reports the visual viewport unrounded; the DOM rounds it.
    expect(meta.viewport.width).toBeCloseTo(viewport.w, -0.5);
    expect(meta.viewport.height).toBeCloseTo(viewport.h, -0.5);
    // Long side capped at 1568; scale = image px per CSS px.
    expect(Math.max(meta.width, meta.height)).toBe(1568);
    expect(meta.scale).toBeCloseTo(meta.width / viewport.w, 3);
    expect(meta.scale).toBeLessThan(2);
  });

  it("never resizes the page while capturing", async () => {
    // The debugging banner settles the viewport after attaching; start counting now.
    await page("view.resizes = 0; view.width = innerWidth; view.height = innerHeight");
    await screenshot({ tabId });
    await screenshot({ tabId, format: "png", region: { x: 10, y: 10, width: 300, height: 200 } });
    await screenshot({ tabId, format: "png" });
    await sleep(200);
    const now = await page<{ width: number; height: number; resizes: number; w: number; h: number }>(
      "({ ...view, w: innerWidth, h: innerHeight })",
    );
    expect(now.resizes).toBe(0);
    expect({ w: now.w, h: now.h }).toEqual({ w: now.width, h: now.height });
  });

  it("clicks, double-clicks and right-clicks the button", async () => {
    const at = await centre("#btn");
    const clicked = await call("click", { ...at });
    expect(clicked.tabId).toBe(tabId);
    expect(clicked.x).toBeCloseTo(80, 0); // 20 + 120 / 2 CSS px
    expect(clicked.y).toBeCloseTo(40, 0);
    expect(await page("state.clicks")).toBe(1);

    await call("click", { ...at, clickCount: 2 });
    expect(await page("({ clicks: state.clicks, dblclicks: state.dblclicks })")).toEqual({ clicks: 3, dblclicks: 1 });

    await call("click", { ...at, button: "right" });
    expect(await page("state.contextmenus")).toBe(1);
  });

  it("types into the input, replaces it with ctrl+a, and submits with Enter", async () => {
    await call("click", await centre("#inp"));
    expect(await page("document.activeElement.id")).toBe("inp");
    await call("type", { text: "hello" });
    expect(await page("inp.value")).toBe("hello");
    await call("key", { keys: "ctrl+a" });
    await call("type", { text: "world" });
    expect(await page("inp.value")).toBe("world");
    await call("key", { keys: "shift+Home Backspace" });
    expect(await page("inp.value")).toBe("");
    await call("type", { text: "done" });
    await call("key", { keys: "Enter" });
    expect(await page("state.submitted")).toBe("done");
    expect(await page("state.keys")).toEqual(["ctrl+Control", "ctrl+a", "Shift", "Home", "Backspace", "Enter"]);
  });

  it("scrolls the div under the pointer", async () => {
    await call("scroll", { ...(await centre("#scroller")), deltaY: 300 });
    const top = await poll(() => page<number>("scroller.scrollTop"), (v) => v > 0, "the div to scroll");
    expect(top).toBeGreaterThan(0);
    expect(await page("document.scrollingElement.scrollTop")).toBe(0);
  });

  it("drags an element", async () => {
    const from = await centre("#drag");
    const to = { x: from.x + Math.round(100 * scale), y: from.y + Math.round(50 * scale) };
    await call("drag", { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, steps: 5 });
    const moved = await page<{ left: number; top: number }>("state.drag");
    expect(moved.left).toBeGreaterThanOrEqual(399);
    expect(moved.left).toBeLessThanOrEqual(401);
    expect(moved.top).toBeGreaterThanOrEqual(69);
    expect(moved.top).toBeLessThanOrEqual(71);
  });

  it("mouse_move hovers", async () => {
    await page(`window.hovered = false; btn.addEventListener("mouseenter", () => (window.hovered = true))`);
    await call("mouse_move", { x: 1, y: 1 });
    await call("mouse_move", await centre("#btn"));
    expect(await page("window.hovered")).toBe(true);
  });

  it("zooms into a region at device resolution without changing click coordinates", async () => {
    const at = await centre("#btn");
    const region = { x: at.x - 50, y: at.y - 25, width: 100, height: 50 };
    const { data, mimeType, meta } = await screenshot({ tabId, format: "png", region });
    expect(mimeType).toBe("image/png");
    expect(Buffer.from(data, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(meta.region).toEqual(region);
    // 100 screenshot px = 100 / scale CSS px, rendered at devicePixelRatio 2.
    expect(meta.scale).toBeCloseTo(2, 1);
    expect(meta.width).toBeCloseTo((100 / scale) * 2, -1);
    // Clicks still use the full screenshot's frame.
    const before = await page<number>("state.clicks");
    await call("click", at);
    expect(await page("state.clicks")).toBe(before + 1);
  });

  it("rejects points outside the screenshot and bad keys", async () => {
    const outside = await callRaw("click", { x: 5000, y: 10 });
    expect(outside.isError).toBe(true);
    expect(JSON.stringify(outside.content)).toMatch(/outside the screenshot.*invalid_params/);
    const badKey = await callRaw("key", { keys: "ctrl+nope" });
    expect(badKey.isError).toBe(true);
    expect(JSON.stringify(badKey.content)).toMatch(/unknown key/);
  });

  it("waits", async () => {
    const started = Date.now();
    expect(await call("wait", { ms: 200 })).toEqual({ waited: 200 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  });

  it("refuses to screenshot a background tab instead of activating it", async () => {
    const other = (await call("tab_create", { url: `${pageUrl}?background` })).tab.id;
    const started = Date.now();
    const result = await callRaw("screenshot", { tabId });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/tab_hidden/);
    expect(Date.now() - started).toBeLessThan(5_000);
    // The new tab stays in front.
    const tabs = (await call("tabs_list")).tabs as { id: number; active: boolean }[];
    expect(tabs.find((t) => t.id === other)?.active).toBe(true);
    expect(tabs.find((t) => t.id === tabId)?.active).toBe(false);
  });
});
