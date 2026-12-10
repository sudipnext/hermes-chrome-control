// `npm run amo:screenshots`: re-take the addons.mozilla.org listing
// screenshots in docs/amo/screenshots/ (opt-in, needs network; skipped unless
// AMO_SCREENSHOTS=1). Runs the listed build (extension/dist/firefox-amo) in a
// throwaway headless Firefox profile (test/integration/firefox.ts), drives it
// through the MCP server like Hermes does, and captures the page with WebDriver
// BiDi, so the pointer and control bar show (the agent's own screenshot tool
// hides them).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpServerEntry, repoRoot, sleep } from "../test/integration/harness.js";
import { TestFirefox, firefoxAvailable } from "../test/integration/firefox.js";

const SITE = process.env.E2E_SITE ?? "https://en.wikipedia.org/wiki/Web_browser";
const GECKO_ID = "hermes-chrome-control@sudipnext.github.io";
/** Pinned so the popup can be opened as a page: moz-extension://<uuid>/popup.html. */
const EXTENSION_UUID = "6f1f2a3e-0b7c-4d2e-9a51-3c8d2e7b9f10";
const out = join(repoRoot, "docs/amo/screenshots");
const WIDTH = 1280;
const HEIGHT = 800;

/**
 * A minimal Marionette client. WebDriver BiDi can't open an extension page,
 * but Firefox's own (chrome) code can: that is how the popup gets a tab.
 */
class Marionette {
  private buf = "";
  private id = 0;
  private readonly waiters: Array<(msg: unknown[]) => void> = [];
  private constructor(private readonly sock: Socket) {
    sock.on("data", (d) => {
      this.buf += d;
      for (;;) {
        const m = /^(\d+):/.exec(this.buf);
        if (!m || this.buf.length < m[0].length + Number(m[1])) break;
        const msg = JSON.parse(this.buf.slice(m[0].length, m[0].length + Number(m[1])));
        this.buf = this.buf.slice(m[0].length + Number(m[1]));
        this.waiters.shift()?.(msg);
      }
    });
  }

  static async connect(profileDir: string): Promise<Marionette> {
    const portFile = join(profileDir, "MarionetteActivePort");
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
    const client = new Marionette(connect(Number(readFileSync(portFile, "utf8")), "127.0.0.1"));
    await new Promise((r) => client.waiters.push(r)); // the greeting
    await client.send("WebDriver:NewSession", {});
    return client;
  }

  async send(name: string, params: Record<string, unknown>): Promise<unknown> {
    const reply = new Promise<unknown[]>((r) => this.waiters.push(r));
    const body = JSON.stringify([0, ++this.id, name, params]);
    this.sock.write(`${Buffer.byteLength(body)}:${body}`);
    const [, , error, result] = await reply;
    if (error) throw new Error(`${name}: ${JSON.stringify(error)}`);
    return (result as { value?: unknown })?.value ?? result;
  }

  close(): void {
    this.sock.destroy();
  }
}

describe.skipIf(!firefoxAvailable || process.env.AMO_SCREENSHOTS !== "1")("AMO listing screenshots", () => {
  const firefox = new TestFirefox("amo");
  let client: Client;
  let tabId: number;
  let pageUrl: string;

  const textOf = (r: CallToolResult) => {
    const c = r.content.find((x) => x.type === "text");
    return c?.type === "text" ? c.text : "";
  };
  const callRaw = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: { browser: "firefox", ...args } }, undefined, { timeout: 120_000 })) as CallToolResult;
  async function json(name: string, args: Record<string, unknown> = {}) {
    const r = await callRaw(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r)}`);
    return JSON.parse(textOf(r));
  }
  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 20_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read().catch(() => undefined as T);
      if (ok(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(100);
    }
  }

  /** The tab as the user sees it, overlay included, as a PNG. */
  async function capture(context: string, file: string, clip?: { x: number; y: number; width: number; height: number }) {
    const { data } = (await firefox.bidi!.send("browsingContext.captureScreenshot", {
      context,
      origin: "viewport",
      ...(clip ? { clip: { type: "box", ...clip } } : {}),
    })) as { data: string };
    const path = join(out, file);
    writeFileSync(path, Buffer.from(data, "base64"));
    return path;
  }

  beforeAll(async () => {
    execFileSync("npm", ["run", "build:amo"], { cwd: repoRoot, stdio: "inherit" });
    mkdirSync(out, { recursive: true });
    const install = firefox.install();
    expect(install.status, install.stderr).toBe(0);
    await firefox.launch({
      extensionDir: join(repoRoot, "extension/dist/firefox-amo"),
      prefs: { "extensions.webextensions.uuids": JSON.stringify({ [GECKO_ID]: EXTENSION_UUID }), "marionette.port": 0 },
      args: ["--marionette"],
      // Marionette's chrome context (to open the popup page) needs it.
      env: { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
    });
    await firefox.waitForReady();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: {
        ...(process.env as Record<string, string>),
        HERMES_CHROME_CONTROL_SOCKET_FIREFOX: firefox.socketPath,
        HERMES_CHROME_CONTROL_SOCKET_CHROME: `${firefox.socketPath}.none`,
      },
      stderr: "pipe",
    });
    client = new Client({ name: "amo-screenshots", version: "0" });
    await client.connect(transport);
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await firefox.dispose();
  });

  it("captures the approval prompt, the pointer and control bar, and the popup", async () => {
    tabId = (await json("tab_create", {})).tab.id;
    pageUrl = (await json("navigate", { tabId, url: SITE, timeoutMs: 45_000 })).tab.url;
    const context = await firefox.bidi!.contextFor(pageUrl);
    await firefox.bidi!.send("browsingContext.setViewport", { context, viewport: { width: WIDTH, height: HEIGHT } });

    const tree = textOf(await callRaw("read_page", { tabId, filter: "interactive" }));
    const search = /\[(e\d+)\][^\n]*searchbox|searchbox[^\n]*\[(e\d+)\]/i.exec(tree) ?? /\[(e\d+)\][^\n]*Search|Search[^\n]*\[(e\d+)\]/.exec(tree);
    const ref = search?.[1] ?? search?.[2];
    expect(ref, tree.slice(0, 3000)).toBeDefined();

    // 2: the first action on a new site waits for the user.
    const pending = callRaw("click", { tabId, ref });
    const allow = await poll(() => firefox.bidi!.barButton(pageUrl, "allow-always"), (b) => b !== undefined, "the approval prompt");
    await sleep(800);
    await capture(context, "2-site-approval.png");
    await firefox.bidi!.click(pageUrl, allow!);
    const clicked = await pending;
    expect(clicked.isError, textOf(clicked)).toBeFalsy();

    // 1: Hermes has typed a search, pointer on the button, control bar below.
    await json("type", { tabId, text: "Firefox" });
    await sleep(300);
    const atOut = (await json("js", {
      tabId,
      code: // The search button (hovering a link would open the site's link preview).
        "(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Search' && x.getBoundingClientRect().width > 0); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 + 4 }; })()",
    })).output as unknown;
    const at = (typeof atOut === "string" ? JSON.parse(atOut) : atOut) as { x: number; y: number };
    const shot = await json("screenshot", { tabId, format: "png" });
    await json("mouse_move", { tabId, x: at.x * shot.scale, y: at.y * shot.scale });
    await sleep(800);
    const page = await capture(context, "1-control-bar.png");

    // 3: the toolbar popup (opened as a page), drawn over the page where Firefox shows it.
    const popup = join(out, "popup-raw.png");
    // Firefox allows one WebDriver session: hand ours over to Marionette.
    await firefox.releaseBidi();
    const marionette = await Marionette.connect(firefox.profileDir);
    try {
      await marionette.send("Marionette:SetContext", { value: "chrome" });
      await marionette.send("WebDriver:ExecuteScript", {
        script:
          "gBrowser.selectedTab = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });",
        args: [`moz-extension://${EXTENSION_UUID}/popup.html`],
      });
      await marionette.send("Marionette:SetContext", { value: "content" });
      const handles = (await marionette.send("WebDriver:GetWindowHandles", {})) as string[];
      await marionette.send("WebDriver:SwitchToWindow", { handle: handles.at(-1) });
      await sleep(2000);
      const height = (await marionette.send("WebDriver:ExecuteScript", {
        script: "return Math.ceil(document.body.getBoundingClientRect().height);",
        args: [],
      })) as number;
      const png = (await marionette.send("WebDriver:TakeScreenshot", { full: false, hash: false })) as string;
      writeFileSync(popup, Buffer.from(png, "base64"));
      execFileSync("magick", [popup, "-crop", `320x${Math.min(height, HEIGHT - 20)}+0+0`, "+repage", popup]);
    } finally {
      marionette.close();
    }
    execFileSync("magick", [
      page,
      "(",
      popup,
      "-bordercolor",
      "#d0d0d7",
      "-border",
      "1",
      "(",
      "+clone",
      "-background",
      "black",
      "-shadow",
      "40x6+0+3",
      ")",
      "+swap",
      "-background",
      "none",
      "-layers",
      "merge",
      "+repage",
      ")",
      "-geometry",
      `+${WIDTH - 320 - 24}+4`,
      "-composite",
      join(out, "3-popup.png"),
    ]);
    execFileSync("rm", ["-f", popup]);
  });
});
