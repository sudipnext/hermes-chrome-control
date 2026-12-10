// End-to-end through the real MCP server: an MCP client starts
// mcp-server/dist/main.js over stdio, which talks to the native host socket of
// a headless Chrome for Testing running the extension.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestBrowser, chromeAvailable, mcpServerEntry, repoRoot } from "./harness.js";

const manifest = JSON.parse(readFileSync(join(repoRoot, "extension/manifest.json"), "utf8"));

const dataPage = (title: string) => `data:text/html,<title>${title}</title><h1>${title}</h1>`;

describe.skipIf(!chromeAvailable)("MCP tab tools against Chrome", () => {
  const browser = new TestBrowser("mcp");
  let client: Client;
  let serverStderr = "";

  /** A local file:// page (chrome.tabs.update ignores data: URLs). */
  function filePage(title: string): string {
    const path = join(browser.profileDir, `${title}.html`);
    writeFileSync(path, `<title>${title}</title><h1>${title}</h1>`);
    return pathToFileURL(path).href;
  }

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = result.content[0];
    const text = first?.type === "text" ? first.text : "";
    if (result.isError) throw new Error(`${name} failed: ${text}\nserver stderr:\n${serverStderr}`);
    return JSON.parse(text);
  }

  async function callExpectingError(name: string, args: Record<string, unknown>): Promise<string> {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    expect(result.isError).toBe(true);
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
  }

  beforeAll(async () => {
    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    // install.sh prints the Hermes config pointing at the server we test here.
    expect(install.stdout).toContain(`args: ["${mcpServerEntry}"]`);
    browser.launch();
    await browser.waitForSocket();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
    await browser.dispose();
  });

  it("reports a connected extension", async () => {
    expect(await call("status")).toMatchObject({
      connected: true,
      extensionVersion: manifest.version,
      socketPath: browser.socketPath,
    });
  });

  it("does not list tabs outside the Hermes group", async () => {
    // Chrome's own about:blank tab is not in the group.
    expect(await call("tabs_list")).toEqual({ tabs: [] });
  });

  let tabId: number;

  it("tab_create opens a tab in a new Hermes group and waits for it to load", async () => {
    const created = await call("tab_create", { url: dataPage("One") });
    expect(created).toMatchObject({ loaded: true, groupCreated: true, tab: { title: "One", active: true } });
    tabId = created.tab.id;
    expect(tabId).toBeGreaterThan(0);
  });

  it("navigate loads a local file URL in that tab", async () => {
    const url = filePage("Two");
    const nav = await call("navigate", { tabId, url });
    expect(nav).toEqual({ loaded: true, tab: { id: tabId, title: "Two", url, active: true } });
  });

  it("tabs_list shows the Hermes tab", async () => {
    expect(await call("tabs_list")).toEqual({
      tabs: [{ id: tabId, url: filePage("Two"), title: "Two", active: true }],
    });
  });

  it("navigate back / forward step one page at a time", async () => {
    await call("navigate", { tabId, url: filePage("Three") });
    // Defaults to the active Hermes tab.
    expect(await call("navigate", { action: "back" })).toMatchObject({ loaded: true, tab: { id: tabId, title: "Two" } });
    expect(await call("navigate", { action: "forward" })).toMatchObject({ loaded: true, tab: { title: "Three" } });
    expect(await call("navigate", { action: "back" })).toMatchObject({ loaded: true, tab: { title: "Two" } });
    expect(await call("navigate", { action: "back" })).toMatchObject({ loaded: true, tab: { title: "One" } });
    expect(await callExpectingError("navigate", { action: "back" })).toMatch(/no page to go back to/);
    expect(await call("navigate", { action: "reload" })).toMatchObject({ loaded: true, tab: { title: "One" } });
  });

  it("rejects disallowed URLs and unknown tabs", async () => {
    expect(await callExpectingError("navigate", { tabId, url: "javascript:alert(1)" })).toMatch(/invalid_params/);
    expect(await callExpectingError("navigate", { tabId, url: dataPage("X") })).toMatch(/use tab_create/);
    expect(await callExpectingError("tab_select", { tabId: 987654 })).toMatch(/tab_not_found/);
  });

  it("a second tab_create reuses the group; tab_select and tab_close work", async () => {
    const second = await call("tab_create", {});
    expect(second.groupCreated).toBe(false);
    expect((await call("tab_select", { tabId })).active).toBe(true);
    expect(await call("tab_close", { tabId: second.tab.id })).toEqual({ closed: second.tab.id });
    const { tabs } = await call("tabs_list");
    expect(tabs.map((t: { id: number }) => t.id)).toEqual([tabId]);
  });

  it("tells the agent when Chrome goes away", async () => {
    await browser.stop();
    const text = await callExpectingError("tabs_list", {});
    expect(text).toMatch(/Chrome extension (not connected|disconnected)/);
    expect(await call("status")).toMatchObject({ connected: false });
  });
});
