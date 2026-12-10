// "Allow all sites" end to end against headless Chrome for Testing: the user
// turns it on in the toolbar popup (real clicks on the switch and on Confirm,
// over a separate DevTools connection), after which actions on a never-approved
// origin run without a prompt, while the blocklist and the sensitive-field
// guard still refuse. The page-world js tool can't reach extension storage.
// Turning it off brings the prompt back; turning it on releases a waiting one.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";

const PAGE = `<!doctype html>
<title>Allow all test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #btn { position: absolute; left: 40px; top: 100px; width: 120px; height: 40px; }
  #pw { position: absolute; left: 40px; top: 200px; }
</style>
<button id="btn">Press</button>
<input id="pw" type="password" aria-label="Password">
<script>window.clicks = 0; btn.addEventListener("click", () => window.clicks++);</script>`;

interface DomNode {
  nodeId: number;
  nodeName: string;
  nodeValue?: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

function walk(node: DomNode, visit: (n: DomNode) => void): void {
  visit(node);
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) walk(child, visit);
}

const hasClass = (n: DomNode, cls: string) => {
  const a = n.attributes ?? [];
  const i = a.indexOf("class");
  return i >= 0 && i % 2 === 0 && a[i + 1]!.split(/\s+/).includes(cls);
};

describe.skipIf(!chromeAvailable)("Allow all sites against Chrome", () => {
  const browser = new TestBrowser("allow-all");
  let client: Client;
  let cdp: CdpClient;
  const servers: Server[] = [];
  const origins: string[] = [];
  let popupUrl: string;
  let serverStderr = "";
  let tabId: number;

  const textOf = (r: CallToolResult) => (r.content[0]?.type === "text" ? r.content[0].text : "");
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

  /** The overlay's texts and the approval prompt's Allow once button, read through the closed shadow root. */
  async function overlay(url: string) {
    const session = await cdp.sessionFor(url);
    const { root } = await cdp.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, session);
    const texts: string[] = [];
    let asking = false;
    walk(root, (n) => {
      if (hasClass(n, "bar") && hasClass(n, "asking")) asking = true;
      if (n.nodeName === "#text" && n.nodeValue?.trim()) texts.push(n.nodeValue.trim());
    });
    return { texts, asking };
  }

  /** A real mouse click on an element of the popup page, as the user would make. */
  async function popupClick(id: string) {
    const session = await cdp.sessionFor(popupUrl);
    const at = await cdp.evaluate<{ x: number; y: number }>(
      popupUrl,
      `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 }, session);
    }
  }
  const popup = <T = any>(expression: string) => cdp.evaluate<T>(popupUrl, expression);
  const stored = () => popup<boolean | undefined>(`chrome.storage.local.get("allowAllSites").then((r) => r.allowAllSites)`);
  const badge = () => popup<string>(`chrome.action.getBadgeText({})`);

  beforeAll(async () => {
    const serve = (_req: unknown, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    };
    for (let i = 0; i < 3; i++) {
      const server = createServer(serve);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      servers.push(server);
      origins.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    }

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

    popupUrl = `${await cdp.extensionBase()}popup.html`;
    await cdp.send("Target.createTarget", { url: popupUrl, newWindow: true });
    await poll(() => popup("!!document.getElementById('allow-all') && typeof chrome.storage !== 'undefined'").catch(() => false), Boolean, "the popup");
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("is off by default, and status says so", async () => {
    expect(await call("status")).toMatchObject({ connected: true, allowAllSites: false });
    expect(await stored()).toBeUndefined();
    expect(await popup("document.getElementById('allow-all').checked")).toBe(false);
  });

  it("turns on only after the user confirms in the popup", async () => {
    await popupClick("allow-all");
    await poll(() => popup("!document.getElementById('allow-all-confirm').hidden"), Boolean, "the confirm step");
    // Not on yet: the switch stays off until Confirm.
    expect(await popup("document.getElementById('allow-all').checked")).toBe(false);
    expect(await stored()).toBeUndefined();

    // Cancel leaves it off.
    await popupClick("allow-all-cancel");
    expect(await popup("document.getElementById('allow-all-confirm').hidden")).toBe(true);
    expect(await stored()).toBeUndefined();

    await popupClick("allow-all");
    await poll(() => popup("!document.getElementById('allow-all-confirm').hidden"), Boolean, "the confirm step");
    await popupClick("allow-all-ok");
    await poll(stored, (v) => v === true, "the setting to be stored");
    expect(await popup("document.getElementById('allow-all').checked")).toBe(true);
    // The approved-sites list says the setting overrides it.
    expect(await popup("document.getElementById('sites-override').hidden")).toBe(false);
    expect(await call("status")).toMatchObject({ allowAllSites: true });
    await poll(badge, (t) => t === "all", "the badge");
  });

  it("acts on a never-approved origin without a prompt, and the control bar says all sites are allowed", async () => {
    const url = `${origins[0]}/page`;
    tabId = (await call("tab_create", { url })).tab.id;
    await call("click", { tabId, x: 100, y: 120 });
    expect(await cdp.evaluate(url, "window.clicks")).toBe(1);
    expect(await popup(`chrome.runtime.sendMessage({ type: "hermes:control", action: "status" }).then((s) => s.approvals)`)).toEqual([]);
    const o = await poll(
      () => overlay(url),
      (v) => v.texts.includes("Hermes is controlling this tab · All sites allowed"),
      "the control bar",
    );
    expect(o.asking).toBe(false);
    // Nothing was recorded for the origin.
    expect(await popup(`chrome.storage.local.get("approvedSites").then((r) => r.approvedSites ?? {})`)).toEqual({});
  });

  it("can't be reached from the page world: the js tool sees no extension storage", async () => {
    const result = await call("js", {
      tabId,
      code: `[typeof chrome === "undefined" ? "no chrome" : typeof chrome.storage, typeof chrome?.runtime?.sendMessage]`,
    });
    expect(JSON.parse(result.output)).toEqual(["undefined", "undefined"]);
  });

  it("still refuses blocked sites", async () => {
    expect(await callExpectingError("navigate", { tabId, url: "https://www.paypal.com/signin" })).toMatch(/\[site_blocked\]/);
    // A page the user blocks while Hermes is on it: reads and actions are refused.
    await popup(`chrome.storage.local.set({ blocklist: ["127.0.0.1  # test rule"] })`);
    expect(await callExpectingError("click", { tabId, x: 100, y: 120 })).toMatch(/test rule.*\[site_blocked\]/s);
    expect(await callExpectingError("get_text", { tabId })).toMatch(/\[site_blocked\]/);
    await popup(`chrome.storage.local.remove("blocklist")`);
  });

  it("still refuses to type into a password field", async () => {
    expect((await callRaw("read_page", { tabId })).isError).toBeFalsy();
    const { matches } = await call("find", { tabId, query: "Password" });
    const ref = matches.find((m: { line: string; ref?: string }) => m.ref && m.line.includes('"Password"'))?.ref;
    expect(ref, JSON.stringify(matches)).toBeTruthy();
    expect(await callExpectingError("type", { tabId, ref, text: "hunter2" })).toMatch(/password field.*\[sensitive_field\]/s);
    expect(await cdp.evaluate(`${origins[0]}/page`, "pw.value")).toBe("");
  });

  it("turning it off brings the prompt back; turning it on lets the waiting action go ahead", async () => {
    // Off is immediate: no confirm step.
    await popupClick("allow-all");
    await poll(stored, (v) => v === false, "the setting to be off");
    expect(await popup("document.getElementById('allow-all-confirm').hidden")).toBe(true);
    expect(await popup("document.getElementById('sites-override').hidden")).toBe(true);
    expect(await call("status")).toMatchObject({ allowAllSites: false });
    await poll(badge, (t) => t === "on", "the badge");

    const url = `${origins[1]}/page`;
    const other = (await call("tab_create", { url })).tab.id;
    let settled = false;
    const clicking = callRaw("click", { tabId: other, x: 100, y: 120 }).finally(() => (settled = true));
    await poll(() => overlay(url), (v) => v.asking, "the approval prompt");
    await sleep(300);
    expect(settled).toBe(false);

    await popupClick("allow-all");
    await poll(() => popup("!document.getElementById('allow-all-confirm').hidden"), Boolean, "the confirm step");
    await popupClick("allow-all-ok");
    const result = await clicking;
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(await cdp.evaluate(url, "window.clicks")).toBe(1);
    await poll(() => overlay(url), (v) => !v.asking, "the prompt to go away");

    // And off again: a third origin asks.
    await popupClick("allow-all");
    await poll(stored, (v) => v === false, "the setting to be off");
    const third = `${origins[2]}/page`;
    const thirdTab = (await call("tab_create", { url: third })).tab.id;
    const asking = callRaw("click", { tabId: thirdTab, x: 100, y: 120 });
    await poll(() => overlay(third), (v) => v.asking, "the approval prompt");
    await popup(`chrome.runtime.sendMessage({ type: "hermes:control", action: "stop" })`);
    expect(textOf(await asking)).toMatch(/\[stopped_by_user\]/);
  });
});
