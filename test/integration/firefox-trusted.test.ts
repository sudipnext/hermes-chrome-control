// Firefox trusted input end to end: Firefox runs with --remote-debugging-port,
// the native host finds its WebDriver BiDi endpoint on its own (the parent
// Firefox's profile), and click/type/key/scroll/drag/mouse_move reach the
// page as isTrusted events, labelled inputMode "trusted". The safety checks
// still run first (password field, file chooser). Page state is read through
// the js tool: the test hands its BiDi session to the host (Firefox allows one).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpServerEntry, sleep } from "./harness.js";
import { TestFirefox, firefoxAvailable } from "./firefox.js";

const PAGE = `<!doctype html>
<title>Trusted input test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #btn { position: absolute; left: 20px; top: 20px; width: 120px; height: 40px; }
  #f { position: absolute; left: 20px; top: 80px; }
  #inp { width: 200px; height: 30px; }
  #scroller { position: absolute; left: 20px; top: 140px; width: 200px; height: 100px; overflow: auto; }
  #scroller div { height: 1000px; }
  #drag { position: absolute; left: 300px; top: 20px; width: 50px; height: 50px; background: red; }
  #pw { position: absolute; left: 20px; top: 260px; }
  #file { position: absolute; left: 20px; top: 300px; }
  #hover { position: absolute; left: 400px; top: 140px; width: 100px; height: 40px; background: #ccc; }
</style>
<button id="btn">Press</button>
<form id="f"><input id="inp" autocomplete="off"></form>
<div id="scroller"><div>tall</div></div>
<div id="drag"></div>
<input id="pw" type="password">
<input id="file" type="file">
<div id="hover">hover</div>
<script>
  window.state = { clicks: [], dblclicks: 0, contextmenus: 0, submitted: null, keys: [], drag: null, wheel: null, hover: null };
  btn.addEventListener("click", (e) => state.clicks.push(e.isTrusted));
  btn.addEventListener("dblclick", () => state.dblclicks++);
  btn.addEventListener("contextmenu", (e) => { e.preventDefault(); state.contextmenus++; });
  f.addEventListener("submit", (e) => { e.preventDefault(); state.submitted = inp.value; });
  inp.addEventListener("keydown", (e) => state.keys.push((e.isTrusted ? "" : "untrusted:") + (e.ctrlKey ? "ctrl+" : "") + e.key));
  scroller.addEventListener("wheel", (e) => (state.wheel = e.isTrusted));
  hover.addEventListener("mouseover", (e) => (state.hover = e.isTrusted));
  let start = null;
  drag.addEventListener("mousedown", (e) => {
    start = { x: e.clientX, y: e.clientY, left: drag.offsetLeft, top: drag.offsetTop, trusted: e.isTrusted };
  });
  addEventListener("mousemove", (e) => {
    if (!start) return;
    drag.style.left = start.left + e.clientX - start.x + "px";
    drag.style.top = start.top + e.clientY - start.y + "px";
  });
  addEventListener("mouseup", (e) => {
    if (start) state.drag = { left: drag.offsetLeft, top: drag.offsetTop, trusted: start.trusted && e.isTrusted };
    start = null;
  });
</script>`;

function textOf(r: CallToolResult): string {
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

describe.skipIf(!firefoxAvailable)("Firefox trusted input over WebDriver BiDi", () => {
  const firefox = new TestFirefox("trusted");
  let server: Server;
  let url = "";
  let client: Client;
  let stderr = "";
  let tabId = 0;
  let scale = 1;

  async function callRaw(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    return (await client.callTool({ name, arguments: { browser: "firefox", tabId, ...args } }, undefined, { timeout: 120_000 })) as CallToolResult;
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
  /** Evaluate in the page through the js tool. */
  async function page<T = any>(expression: string): Promise<T> {
    const r = await call("js", { code: `JSON.stringify(${expression})` });
    return JSON.parse(JSON.parse(r.output)) as T;
  }
  async function centre(selector: string): Promise<{ x: number; y: number }> {
    const r = await page<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    return { x: Math.round(r.x * scale), y: Math.round(r.y * scale) };
  }

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/trusted`;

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
    client = new Client({ name: "firefox-trusted-test", version: "0" });
    await client.connect(transport);

    tabId = (await call("tab_create", { url })).tab.id;
    const shot = await callRaw("screenshot");
    scale = JSON.parse(textOf({ content: shot.content.filter((c) => c.type === "text") } as CallToolResult)).scale;
    // Approve the site with the test's BiDi session (the host can't have one yet).
    const running = callRaw("mouse_move", { x: 1, y: 1 });
    let always: { x: number; y: number } | undefined;
    for (const deadline = Date.now() + 15_000; !always && Date.now() < deadline; await sleep(100)) {
      always = await firefox.bidi!.barButton(url, "allow-always").catch(() => undefined);
    }
    expect(always, "the approval prompt").toBeDefined();
    await firefox.bidi!.click(url, always!);
    const moved = await running;
    expect(moved.isError, textOf(moved)).toBeFalsy();
    // Hand the session over; the host retries BiDi a few seconds after a failure.
    await firefox.releaseBidi();
    const deadline = Date.now() + 20_000;
    for (;;) {
      const status = await call("status", { tabId: undefined });
      const ff = status.browsers?.find((b: { browser: string }) => b.browser === "firefox") ?? status;
      if (ff.inputMode === "trusted") break;
      if (Date.now() > deadline) throw new Error(`Firefox input never became trusted: ${JSON.stringify(status)}\n${firefox.output}`);
      await sleep(500);
    }
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await firefox.dispose();
    server?.close();
  });

  it("status reports trusted input and the BiDi endpoint", async () => {
    const status = await call("status", { tabId: undefined });
    const ff = status.browsers.find((b: { browser: string }) => b.browser === "firefox");
    expect(ff).toMatchObject({ connected: true, inputMode: "trusted" });
    expect(ff.inputNote).toMatch(/WebDriver BiDi at ws:\/\/127\.0\.0\.1:\d+\/session/);
  });

  it("clicks, double-clicks and right-clicks with trusted events", async () => {
    const at = await centre("#btn");
    expect(await call("click", at)).toMatchObject({ tabId, inputMode: "trusted" });
    expect(await page("state.clicks")).toEqual([true]);
    await call("click", { ...at, clickCount: 2 });
    expect(await page("({ clicks: state.clicks.length, dblclicks: state.dblclicks })")).toEqual({ clicks: 3, dblclicks: 1 });
    await call("click", { ...at, button: "right" });
    expect(await page("state.contextmenus")).toBe(1);
    expect(await page("state.clicks.every(Boolean)")).toBe(true);
  });

  it("types, selects all with ctrl+a, and submits with Enter, all trusted", async () => {
    await call("click", await centre("#inp"));
    expect(await page("document.activeElement.id")).toBe("inp");
    expect(await call("type", { text: "hello" })).toMatchObject({ inputMode: "trusted" });
    expect(await page("inp.value")).toBe("hello");
    expect(await call("key", { keys: "ctrl+a" })).toMatchObject({ inputMode: "trusted" });
    await call("type", { text: "world" });
    expect(await page("inp.value")).toBe("world");
    await call("key", { keys: "Enter" });
    expect(await page("state.submitted")).toBe("world");
    const keys = await page<string[]>("state.keys");
    expect(keys.filter((k) => k.startsWith("untrusted:"))).toEqual([]);
    expect(keys).toContain("ctrl+a");
    expect(keys.at(-1)).toBe("Enter");
  });

  it("scrolls with a trusted wheel event", async () => {
    expect(await call("scroll", { ...(await centre("#scroller")), deltaY: 300 })).toMatchObject({ inputMode: "trusted" });
    for (let i = 0; i < 30 && (await page<number>("scroller.scrollTop")) === 0; i++) await sleep(100);
    expect(await page<number>("scroller.scrollTop")).toBeGreaterThan(0);
    expect(await page("state.wheel")).toBe(true);
  });

  it("drags and hovers with trusted pointer events", async () => {
    const from = await centre("#drag");
    const to = { x: from.x + 100 * scale, y: from.y + 50 * scale };
    expect(await call("drag", { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, steps: 5 })).toMatchObject({ inputMode: "trusted" });
    expect(await page("state.drag")).toEqual({ left: 400, top: 70, trusted: true });
    expect(await call("mouse_move", await centre("#hover"))).toMatchObject({ inputMode: "trusted" });
    expect(await page("state.hover")).toBe(true);
  });

  it("still refuses to type into a password field", async () => {
    await call("click", await centre("#pw"));
    expect(await callError("type", { text: "secret" })).toMatch(/sensitive|password/i);
    expect(await page("pw.value")).toBe("");
  });

  it("still refuses a file chooser, before clicking", async () => {
    expect(await callError("click", await centre("#file"))).toMatch(/untrusted_input_rejected/);
  });
});
