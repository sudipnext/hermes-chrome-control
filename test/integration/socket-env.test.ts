// The MCP server finds the native host's socket without XDG_RUNTIME_DIR.
// Chrome starts the host with XDG_RUNTIME_DIR=/run/user/<uid>; MCP clients
// that filter the environment (the MCP SDK's StdioClientTransport passes only
// HOME, LOGNAME, PATH, SHELL, TERM and USER by default) start the server
// without it. Neither side gets HERMES_CHROME_CONTROL_SOCKET here.
// HERMES_CHROME_CONTROL_RUN_USER_BASE stands in for /run/user, so the test
// never touches the real one (or a real install's host listening there).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestBrowser, chromeAvailable, mcpServerEntry, socketRequest } from "./harness.js";

const uid = process.getuid?.();

describe.skipIf(!chromeAvailable || uid === undefined)("socket path without XDG_RUNTIME_DIR", () => {
  // Short: unix socket paths are capped at 108 bytes.
  const base = mkdtempSync(join(tmpdir(), "hcc-ru-"));
  const runtime = join(base, String(uid));
  const browser = new TestBrowser("socket-env", { socketPath: join(runtime, "hermes-chrome-control-chrome.sock") });
  let client: Client | undefined;
  let serverStderr = "";

  beforeAll(async () => {
    mkdirSync(runtime, { mode: 0o700 });
    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch([], { env: { XDG_RUNTIME_DIR: runtime }, defaultSocket: true });
    await browser.waitForReady();
  });

  afterAll(async () => {
    await client?.close();
    await browser.dispose();
    rmSync(base, { recursive: true, force: true });
  });

  it("status is connected from an MCP server started with the SDK's filtered environment", async () => {
    // Only what getDefaultEnvironment() copies, plus the /run/user stand-in.
    const env = { HERMES_CHROME_CONTROL_RUN_USER_BASE: base };
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcpServerEntry], env, stderr: "pipe" });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);
    const result = (await client.callTool({ name: "status", arguments: {} })) as CallToolResult;
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(JSON.parse(text), serverStderr).toMatchObject({ connected: true, socketPath: browser.socketPath });
  });

  it("doctor finds the socket the same way", () => {
    const r = spawnSync(process.execPath, [mcpServerEntry, "doctor"], {
      encoding: "utf8",
      env: { HOME: base, PATH: process.env.PATH, HERMES_CHROME_CONTROL_RUN_USER_BASE: base },
    });
    expect(r.stdout).toContain(`✓ socket: ${browser.socketPath}`);
    expect(r.stdout).toMatch(/✓ extension: connected/);
  });

  it("the Chrome host also answers on the 0.1.3 socket name", async () => {
    // One client at a time: let the MCP server from the first test go.
    await client?.close();
    client = undefined;
    const reply = await socketRequest(join(runtime, "hermes-chrome-control.sock"), { id: "old-1", method: "ping" });
    expect(reply).toMatchObject({ id: "old-1", result: { pong: true, browser: "chrome" } });
  });
});
