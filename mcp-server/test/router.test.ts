// Multi-browser routing through the MCP server: one fake native host per
// browser, the `browser` argument, the default pick and status.
import { duplexPair, type Duplex } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorCodes, Events, LineDecoder, encodeLine, isRequest, type Request } from "@hermes-chrome-control/shared";
import { BridgeError, NOT_CONNECTED_MESSAGE, connectUnixSocket, notConnectedMessage } from "../src/bridge.js";
import { BrowserRouter, NO_BROWSER_MESSAGE } from "../src/router.js";
import { createMcpServer } from "../src/server.js";

class FakeHost {
  up = true;
  received: Request[] = [];
  private server: Duplex | null = null;
  constructor(readonly name: string) {}

  connect = async (): Promise<Duplex> => {
    if (!this.up) throw new BridgeError(ErrorCodes.ExtensionDisconnected, NOT_CONNECTED_MESSAGE);
    const [client, server] = duplexPair();
    this.server = server;
    const decoder = new LineDecoder();
    server.on("data", (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) {
        if (!isRequest(message)) continue;
        this.received.push(message);
        const result =
          message.method === "ping"
            ? { pong: true, version: "9.9.9", allowAllSites: false, browser: this.name, inputMode: this.name === "firefox" ? "synthetic" : "trusted" }
            : { from: this.name, params: message.params ?? null };
        server.write(encodeLine({ id: message.id, result }));
      }
    });
    return client;
  };

  activity(): void {
    this.server!.write(encodeLine({ event: Events.UserActivity, data: { at: Date.now() } }));
  }
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function setup(opts: { chromeUp?: boolean; firefoxUp?: boolean; oldChromeOnly?: boolean } = {}) {
  const chrome = new FakeHost("chrome");
  const firefox = new FakeHost("firefox");
  chrome.up = opts.chromeUp ?? true;
  firefox.up = opts.firefoxUp ?? true;
  const router = new BrowserRouter({
    sockets: [
      { browser: "chrome", path: "/run/chrome.sock", fallback: "/run/old.sock" },
      { browser: "firefox", path: "/run/firefox.sock" },
    ],
    connect: async (path) => {
      if (path === "/run/firefox.sock") return firefox.connect();
      if (opts.oldChromeOnly) {
        if (path === "/run/old.sock") return chrome.connect();
        throw new BridgeError(ErrorCodes.ExtensionDisconnected, NOT_CONNECTED_MESSAGE);
      }
      if (path === "/run/chrome.sock") return chrome.connect();
      throw new BridgeError(ErrorCodes.ExtensionDisconnected, NOT_CONNECTED_MESSAGE);
    },
  });
  const server = createMcpServer(router);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
    router.close();
  });
  const callTool = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { chrome, firefox, router, callTool };
}

const texts = (r: CallToolResult) => r.content.map((c) => (c.type === "text" ? c.text : ""));
const json = (r: CallToolResult) => JSON.parse(texts(r)[0]!);

describe("browser routing", () => {
  it("sends to the named browser and strips `browser` from the params", async () => {
    const { callTool, chrome, firefox } = await setup();
    expect(json(await callTool("tab_create", { browser: "firefox", url: "https://a.test" }))).toMatchObject({
      from: "firefox",
      params: { url: "https://a.test" },
    });
    expect(json(await callTool("tabs_list", { browser: "chrome" }))).toMatchObject({ from: "chrome" });
    expect(firefox.received.map((r) => r.method)).toEqual(["tabs.create"]);
    expect(chrome.received.map((r) => r.method)).toEqual(["tabs.list"]);
  });

  it("defaults to the only connected browser, without a note", async () => {
    const { callTool } = await setup({ chromeUp: false });
    const result = await callTool("tabs_list");
    expect(json(result)).toMatchObject({ from: "firefox" });
    expect(texts(result)).toHaveLength(1);
  });

  it("with both connected, defaults to the last one the user touched and says so", async () => {
    const { callTool, firefox, chrome } = await setup();
    let result = await callTool("tabs_list");
    // No activity yet: Chrome.
    expect(json(result)).toMatchObject({ from: "chrome" });
    expect(texts(result)[1]).toContain("Used Chrome");

    firefox.activity();
    await new Promise((r) => setTimeout(r, 20));
    result = await callTool("tabs_list");
    expect(json(result)).toMatchObject({ from: "firefox" });
    expect(texts(result)[1]).toMatch(/Used Firefox: .*most recent user activity.*browser: "chrome"/);

    await new Promise((r) => setTimeout(r, 5));
    chrome.activity();
    await new Promise((r) => setTimeout(r, 20));
    expect(json(await callTool("tabs_list"))).toMatchObject({ from: "chrome" });
  });

  it("names the browser that isn't connected", async () => {
    const { callTool } = await setup({ firefoxUp: false });
    const result = await callTool("tabs_list", { browser: "firefox" });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/^Firefox is not connected: .*\[browser_not_connected\]$/);
  });

  it("says no browser is connected when neither is", async () => {
    const { callTool } = await setup({ chromeUp: false, firefoxUp: false });
    const result = await callTool("tabs_list");
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain(NO_BROWSER_MESSAGE);
  });

  it("finds a Chrome host on the pre-0.2.0 socket name", async () => {
    const { callTool } = await setup({ oldChromeOnly: true, firefoxUp: false });
    expect(json(await callTool("tabs_list", { browser: "chrome" }))).toMatchObject({ from: "chrome" });
    expect(json(await callTool("status"))).toMatchObject({ connected: true, socketPath: "/run/old.sock" });
  });

  it("status lists every browser", async () => {
    const { callTool } = await setup({ chromeUp: false });
    const status = json(await callTool("status"));
    expect(status).toMatchObject({
      connected: true,
      defaultBrowser: "firefox",
      extensionVersion: "9.9.9",
      inputMode: "synthetic",
      socketPath: "/run/firefox.sock",
      browsers: [
        { browser: "chrome", connected: false, socketPath: "/run/chrome.sock" },
        { browser: "firefox", connected: true, inputMode: "synthetic", socketPath: "/run/firefox.sock" },
      ],
    });
  });

  it("status says which browser tools default to when both are connected", async () => {
    const { callTool, firefox } = await setup();
    await callTool("status");
    firefox.activity();
    await new Promise((r) => setTimeout(r, 20));
    const status = json(await callTool("status"));
    expect(status).toMatchObject({ connected: true, defaultBrowser: "firefox", inputMode: "synthetic" });
    expect(status.note).toContain("Tools default to Firefox");
    expect(status.browsers).toHaveLength(2);
  });
});

describe("BrowserRouter.single", () => {
  it("wraps one bridge as Chrome", async () => {
    const { SocketBridge } = await import("../src/bridge.js");
    const host = new FakeHost("chrome");
    const router = BrowserRouter.single(new SocketBridge({ socketPath: "/x.sock", connect: host.connect }));
    cleanup.push(() => router.close());
    expect(router.browsers).toEqual(["chrome"]);
    expect(await router.request("tabs.list")).toMatchObject({ from: "chrome" });
  });
});

describe("error messages name the browser", () => {
  it("says Firefox when the Firefox extension times out, disconnects or isn't there", async () => {
    let server: Duplex | null = null;
    const router = new BrowserRouter({
      sockets: [{ browser: "firefox", path: "/run/firefox.sock" }],
      requestTimeoutMs: 30,
      // A host that takes requests and never answers.
      connect: async () => {
        const [client, other] = duplexPair();
        server = other;
        other.resume();
        return client;
      },
    });
    cleanup.push(() => router.close());
    await expect(router.request("ping")).rejects.toThrow("no response to ping from the Firefox extension within 30 ms");
    const pending = router.request("tabs.list");
    server!.end();
    await expect(pending).rejects.toThrow(
      "Firefox extension disconnected (Firefox closed or the extension was reloaded); retry once it is back",
    );
    expect(notConnectedMessage("firefox")).toBe("Firefox extension not connected: open Firefox with the Hermes extension enabled");
    await expect(connectUnixSocket("/nonexistent/hermes-firefox.sock", 1_000, "firefox")).rejects.toThrow(
      notConnectedMessage("firefox"),
    );
  });

  it("still says Chrome for Chrome", async () => {
    const router = new BrowserRouter({
      sockets: [{ browser: "chrome", path: "/run/chrome.sock" }],
      requestTimeoutMs: 30,
      connect: async () => {
        const [client, other] = duplexPair();
        other.resume();
        return client;
      },
    });
    cleanup.push(() => router.close());
    await expect(router.request("ping")).rejects.toThrow("no response to ping from the Chrome extension within 30 ms");
    expect(NOT_CONNECTED_MESSAGE).toBe(notConnectedMessage("chrome"));
  });
});
