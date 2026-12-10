// A navigation that never commits doesn't hang the tools: Chrome holds every
// renderer-side DevTools command while a navigation is pending, so the
// extension waits a few seconds, stops the navigation and carries on, and an
// action that starts such a navigation (a link click) still returns.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry } from "./harness.js";

const PAGE = `<!doctype html><title>Start</title>
<style>body { margin: 0 } a { position: absolute; left: 20px; top: 20px; font: 32px sans-serif }</style>
<main><p>Start page</p><a href="/hang">Slow link</a></main>`;

describe.skipIf(!chromeAvailable)("tools while a navigation is pending", () => {
  const browser = new TestBrowser("pending");
  let client: Client;
  let http: Server;
  let origin: string;
  let tabId: number;
  let serverStderr = "";

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = result.content.find((c) => c.type === "text");
    const text = first?.type === "text" ? first.text : "";
    if (result.isError) throw new Error(`${name} failed: ${text}\nserver stderr:\n${serverStderr}`);
    return { result, text };
  }

  beforeAll(async () => {
    http = createServer((req, res) => {
      if (req.url === "/hang") return; // never answers
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=800,600", "--force-device-scale-factor=1", "--remote-debugging-port=0"]);
    await browser.waitForSocket();
    const cdp = await CdpClient.connect(browser.profileDir);
    await cdp.approveSites([origin]);
    cdp.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);
    tabId = JSON.parse((await call("tab_create", { url: `${origin}/start` })).text).tab.id;
  });

  afterAll(async () => {
    await client?.close();
    await browser.dispose();
    http?.closeAllConnections();
    await new Promise((r) => http?.close(r));
  });

  it("get_text and screenshot stop a navigation that never commits", async () => {
    const nav = JSON.parse((await call("navigate", { tabId, url: `${origin}/hang`, timeoutMs: 1_000 })).text);
    expect(nav.loaded).toBe(false);

    const started = Date.now();
    const { text } = await call("get_text", { tabId });
    expect(text).toMatch(/Start page/);
    expect(Date.now() - started).toBeLessThan(20_000);

    const shot = await call("screenshot", { tabId });
    expect(shot.result.content[0]?.type).toBe("image");
  });

  it("a click that starts such a navigation returns, and the next read recovers", async () => {
    const started = Date.now();
    await call("click", { tabId, x: 60, y: 40 });
    expect(Date.now() - started).toBeLessThan(10_000);
    const { text } = await call("read_page", { tabId });
    expect(text).toMatch(/link "Slow link"/);
  });
});
