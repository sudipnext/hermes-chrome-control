// The safety layer end to end against headless Chrome for Testing: site
// approval through the in-page prompt (clicked like a user, over a separate
// DevTools connection), the blocklist (default rules and one edited in the
// popup), the sensitive-field guard, JavaScript dialogs and the js tool.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";

const PAGE = `<!doctype html>
<title>Safety test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #btn { position: absolute; left: 40px; top: 100px; width: 120px; height: 40px; }
  #alert { position: absolute; left: 200px; top: 100px; width: 120px; height: 40px; }
  #name { position: absolute; left: 40px; top: 160px; }
  #pw { position: absolute; left: 40px; top: 200px; }
  #cc { position: absolute; left: 40px; top: 240px; }
</style>
<button id="btn">Press</button>
<button id="alert">Alert</button>
<input id="name" aria-label="Name">
<input id="pw" type="password" aria-label="Password">
<input id="cc" autocomplete="cc-number" aria-label="Card number">
<script>
  window.clicks = 0;
  btn.addEventListener("click", () => window.clicks++);
  document.getElementById("alert").addEventListener("click", () => { alert("Saved!"); window.alerted = true; });
</script>`;

interface DomNode {
  nodeId: number;
  nodeName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

function find(node: DomNode, match: (n: DomNode) => boolean): DomNode | undefined {
  if (match(node)) return node;
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
    const hit = find(child, match);
    if (hit) return hit;
  }
  return undefined;
}

const hasClass = (n: DomNode, cls: string) => {
  const a = n.attributes ?? [];
  const i = a.indexOf("class");
  return i >= 0 && i % 2 === 0 && a[i + 1]!.split(/\s+/).includes(cls);
};

describe.skipIf(!chromeAvailable)("site approval, blocklist, sensitive fields, dialogs and js against Chrome", () => {
  const browser = new TestBrowser("safety");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let otherHttp: Server;
  let origin: string;
  let otherOrigin: string;
  let pageUrl: string;
  let serverStderr = "";
  let tabId: number;

  const textOf = (r: CallToolResult, i = 0) => {
    const c = r.content[i];
    return c?.type === "text" ? c.text : "";
  };
  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  }
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    return JSON.parse(textOf(result));
  }
  async function callExpectingError(name: string, args: Record<string, unknown> = {}) {
    const result = await callRaw(name, args);
    if (!result.isError) throw new Error(`${name} unexpectedly succeeded: ${textOf(result)}`);
    return textOf(result);
  }
  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 10_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (ok(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(50);
    }
  }

  /** The approval button in the overlay's closed shadow root, if the prompt is showing. */
  async function promptButton(cls: string, url = pageUrl): Promise<{ x: number; y: number } | undefined> {
    const session = await cdp.sessionFor(url);
    const { root } = await cdp.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, session);
    const bar = find(root, (n) => hasClass(n, "bar") && hasClass(n, "asking"));
    if (!bar) return undefined;
    const button = find(bar, (n) => hasClass(n, cls));
    if (!button) return undefined;
    try {
      const { model } = await cdp.send<{ model: { border: number[] } }>("DOM.getBoxModel", { nodeId: button.nodeId }, session);
      const [x1, y1, , , x3, y3] = model.border as [number, number, number, number, number, number];
      return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
    } catch {
      return undefined; // not laid out yet
    }
  }

  /** Whether the page carries the Hermes control bar (in or out of a prompt). */
  async function hasControlBar(url: string): Promise<boolean> {
    const session = await cdp.sessionFor(url);
    const { root } = await cdp.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, session);
    return find(root, (n) => hasClass(n, "bar")) !== undefined;
  }

  /** A real mouse click from the test's own DevTools session, as the user would make. */
  async function userClick(at: { x: number; y: number }, url = pageUrl) {
    const session = await cdp.sessionFor(url);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 }, session);
    }
  }

  beforeAll(async () => {
    const serve = (_req: unknown, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    };
    http = createServer(serve);
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    pageUrl = `${origin}/safety`;
    // A second origin, for a tab the agent never gets to act on.
    otherHttp = createServer(serve);
    await new Promise<void>((r) => otherHttp.listen(0, "127.0.0.1", r));
    otherOrigin = `http://127.0.0.1:${(otherHttp.address() as AddressInfo).port}`;

    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=800,600", "--force-device-scale-factor=1", "--remote-debugging-port=0"]);
    await browser.waitForSocket();
    cdp = await CdpClient.connect(browser.profileDir);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);
    // Opening a page needs no approval.
    tabId = (await call("tab_create", { url: pageUrl })).tab.id;
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    http?.closeAllConnections();
    await new Promise((r) => http?.close(r));
    otherHttp?.closeAllConnections();
    await new Promise((r) => otherHttp?.close(r));
  });

  it("reads without approval, then holds an action until the user clicks Allow in the page", async () => {
    for (const tool of ["read_page", "get_text", "screenshot"]) {
      const read = await callRaw(tool, { tabId });
      expect(read.isError, textOf(read)).toBeFalsy();
    }

    let settled = false;
    const clicking = callRaw("click", { tabId, x: 100, y: 120 }).finally(() => (settled = true));
    const allow = await poll(() => promptButton("allow-once"), (b) => b !== undefined, "the approval prompt");
    // The popup lists the same prompt.
    const listed = await cdp.inExtension<string[]>(
      `chrome.runtime.sendMessage({ type: "hermes:control", action: "status" }).then((s) => s.approvals.map((a) => a.origin + " " + a.action))`,
    );
    expect(listed).toEqual([`${origin} click`]);
    await sleep(300);
    expect(settled).toBe(false);
    expect(await cdp.evaluate(pageUrl, "window.clicks")).toBe(0);

    await userClick(allow!);
    const result = await clicking;
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(await cdp.evaluate(pageUrl, "window.clicks")).toBe(1);
    await poll(() => promptButton("allow-once"), (b) => b === undefined, "the prompt to go away");

    // Allowed for the rest of the session: no second prompt.
    await call("click", { tabId, x: 100, y: 120 });
    expect(await cdp.evaluate(pageUrl, "window.clicks")).toBe(2);
    const sites = await cdp.inExtension(`chrome.storage.session.get("sessionSiteDecisions")`);
    expect(sites).toEqual({ sessionSiteDecisions: { [origin]: "once" } });
  });

  it("takes the control bar down after Deny on a tab Hermes never attached to", async () => {
    const url = `${otherOrigin}/deny`;
    const other = (await call("tab_create", { url })).tab.id;
    const clicking = callRaw("click", { tabId: other, x: 100, y: 120 });
    const deny = await poll(() => promptButton("deny", url), (b) => b !== undefined, "the approval prompt");
    await userClick(deny!, url);
    const result = await clicking;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/denied Hermes access to http:\/\/127\.0\.0\.1:\d+.*\[site_denied\]/s);
    // No debugger session on this tab, so nothing is controlling it: the bar goes.
    await poll(() => hasControlBar(url), (shown) => !shown, "the control bar to go away");
    expect(await cdp.evaluate(url, "window.clicks")).toBe(0);
    // Still denied, without a new prompt or bar.
    expect(await callExpectingError("click", { tabId: other, x: 100, y: 120 })).toMatch(/\[site_denied\]/);
    expect(await hasControlBar(url)).toBe(false);
    await call("tab_close", { tabId: other });
  });

  it("refuses blocked sites, including rules the user adds in the popup", async () => {
    const paypal = await callExpectingError("navigate", { tabId, url: "https://www.paypal.com/signin" });
    expect(paypal).toMatch(/^opening https:\/\/www\.paypal\.com\/signin is refused: .*blocklist.*\[site_blocked\]$/s);
    expect(await callExpectingError("tab_create", { url: "chrome://settings" })).toMatch(/\[site_blocked\]/);
    // The tab stayed where it was.
    expect((await call("tabs_list")).tabs.find((t: { id: number }) => t.id === tabId).url).toBe(pageUrl);

    // The user blocks localhost from the popup's editor.
    const localUrl = pageUrl.replace("127.0.0.1", "localhost");
    await cdp.inExtension(`(async () => {
      await new Promise((r) => setTimeout(r, 200));
      const area = document.getElementById("blocklist");
      area.value = area.value + "\\nlocalhost  # test rule";
      document.getElementById("blocklist-save").click();
      await new Promise((r) => setTimeout(r, 200));
      return document.getElementById("blocklist-status").textContent;
    })()`);
    expect(await callExpectingError("navigate", { tabId, url: localUrl })).toMatch(/localhost.*test rule.*\[site_blocked\]/s);
  });

  it("refuses to type into password and card fields", async () => {
    const refOf = async (label: string): Promise<string> => {
      const { matches } = await call("find", { tabId, query: label });
      const hit = matches.find((m: { line: string; ref?: string }) => m.ref && m.line.includes(`"${label}"`));
      if (!hit) throw new Error(`no ref for ${label}: ${JSON.stringify(matches)}`);
      return hit.ref;
    };
    const pw = await refOf("Password");
    const cc = await refOf("Card number");

    expect(await callExpectingError("type", { tabId, ref: pw, text: "hunter2" })).toMatch(
      /refusing to type into a password field: ask the user to fill this field themselves \[sensitive_field\]/,
    );
    expect(await callExpectingError("form_input", { tabId, ref: cc, value: "4111111111111111" })).toMatch(
      /payment card field \(autocomplete=cc-number\): ask the user to fill this field.*\[sensitive_field\]/,
    );
    expect(await cdp.evaluate(pageUrl, "[pw.value, cc.value]")).toEqual(["", ""]);

    const name = await refOf("Name");
    await call("type", { tabId, ref: name, text: "Ada" });
    expect(await cdp.evaluate(pageUrl, "document.getElementById('name').value")).toBe("Ada");
  });

  it("runs JavaScript in the page with the js tool", async () => {
    expect(await call("js", { tabId, code: "document.title" })).toMatchObject({ type: "string", output: '"Safety test"' });
    expect(await call("js", { tabId, code: "await new Promise((r) => setTimeout(() => r({ n: 2 }), 50))" })).toMatchObject({
      output: '{"n":2}',
    });
    expect((await call("js", { tabId, code: "'x'.repeat(500)", max_chars: 100 })).truncated).toBe(true);
    expect(await callExpectingError("js", { tabId, code: "throw new Error('boom')" })).toMatch(/threw: Error: boom.*\[script_error\]/s);
    expect(await callExpectingError("js", { tabId, code: "new Promise(() => {})", timeoutMs: 200 })).toMatch(
      /did not finish within 200 ms \[script_error\]/,
    );
  });

  it("reports an alert() opened by a click, refuses actions while it is open, and dismisses it via dialog", async () => {
    const clicked = await callRaw("click", { tabId, x: 260, y: 120 });
    expect(clicked.isError, textOf(clicked)).toBeFalsy();
    expect(JSON.parse(textOf(clicked))).toMatchObject({ tabId, dialog: { type: "alert", message: "Saved!" } });

    const blocked = await callRaw("screenshot", { tabId });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toMatch(/JavaScript alert \("Saved!"\) is open in tab \d+.*dialog tool.*\[dialog_open\]/s);
    // Every tool result mentions the open dialog.
    expect(textOf(blocked, 1)).toMatch(/JavaScript alert is open in tab \d+: "Saved!"/);

    const handled = await callRaw("dialog", { tabId, action: "dismiss" });
    expect(handled.isError, textOf(handled)).toBeFalsy();
    expect(handled.content).toHaveLength(1);
    expect(JSON.parse(textOf(handled))).toMatchObject({ action: "dismiss", handled: { type: "alert", message: "Saved!" } });
    expect(await poll(() => cdp.evaluate(pageUrl, "window.alerted === true"), (v) => v, "the page to continue")).toBe(true);
    expect((await callRaw("screenshot", { tabId })).isError).toBeFalsy();
    expect(await callExpectingError("dialog", { tabId, action: "dismiss" })).toMatch(/no JavaScript dialog is open/);
  });

  it("answers a prompt() with text", async () => {
    const asked = await call("js", { tabId, code: "window.answer = prompt('Your name?', 'nobody')" });
    expect(asked).toMatchObject({ dialog: { type: "prompt", message: "Your name?", defaultPrompt: "nobody" } });
    await call("dialog", { tabId, action: "accept", text: "Grace" });
    expect(await poll(() => cdp.evaluate(pageUrl, "window.answer"), (v) => v === "Grace", "the answer")).toBe("Grace");
  });
});
