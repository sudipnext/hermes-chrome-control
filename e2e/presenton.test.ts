// Opt-in end-to-end check against a real site (`npm run e2e`, not part of
// `npm test`; needs network access). Chrome for Testing loads the extension,
// the real MCP server is driven by an MCP client, and the agent's flow runs
// on https://presenton.ai: open a Hermes tab, navigate, approve the site by
// clicking "Always allow" in the page's control bar (as the user would),
// screenshot, read the page, click a top-nav link by ref, check the URL
// changed, scroll, screenshot again. No sign-in, no form submission.
// Screenshots land in e2e/artifacts/ (gitignored).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "../test/integration/cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, repoRoot, sleep } from "../test/integration/harness.js";

const SITE = process.env.E2E_SITE ?? "https://presenton.ai";
const artifacts = join(repoRoot, "e2e/artifacts");

interface DomNode {
  nodeId: number;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

function findNode(node: DomNode, match: (n: DomNode) => boolean): DomNode | undefined {
  if (match(node)) return node;
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
    const hit = findNode(child, match);
    if (hit) return hit;
  }
  return undefined;
}

const hasClass = (n: DomNode, cls: string) => {
  const a = n.attributes ?? [];
  const i = a.indexOf("class");
  return i >= 0 && i % 2 === 0 && a[i + 1]!.split(/\s+/).includes(cls);
};

/**
 * Links inside the first navigation landmark of a read_page tree, with their
 * targets. Lines look like `- link "Pricing" [e6] url=https://…`, indented
 * under their parent.
 */
export function topNavLinks(tree: string): Array<{ name: string; ref: string; url?: string }> {
  const lines = tree.split("\n");
  const indent = (l: string) => l.length - l.trimStart().length;
  const start = lines.findIndex((l) => /^\s*(- )?navigation\b/.test(l));
  if (start < 0) return [];
  const links: Array<{ name: string; ref: string; url?: string }> = [];
  for (const line of lines.slice(start + 1)) {
    if (indent(line) <= indent(lines[start]!)) break;
    const m = /^\s*(?:- )?link "([^"]+)" \[(e\d+)\](.*)$/.exec(line);
    if (m && !/offscreen/.test(m[3]!)) links.push({ name: m[1]!, ref: m[2]!, url: /url=(\S+)/.exec(m[3]!)?.[1] });
  }
  return links;
}

describe.skipIf(!chromeAvailable)(`agent flow on ${SITE}`, () => {
  const browser = new TestBrowser("e2e");
  let client: Client;
  let cdp: CdpClient;
  let serverStderr = "";
  let tabId: number;
  let homeUrl: string;
  const log: string[] = [];

  const textOf = (r: CallToolResult) => {
    const c = r.content.find((x) => x.type === "text");
    return c?.type === "text" ? c.text : "";
  };
  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    const started = Date.now();
    const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as CallToolResult;
    log.push(`${name} ${JSON.stringify(args)} -> ${result.isError ? "ERROR " : ""}${Date.now() - started} ms`);
    return result;
  }
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    return result;
  }
  const json = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(textOf(await call(name, args)));

  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 20_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (ok(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(100);
    }
  }

  async function screenshot(file: string) {
    const result = await call("screenshot", { tabId, format: "jpeg", quality: 80 });
    const image = result.content.find((c) => c.type === "image");
    if (image?.type !== "image") throw new Error("screenshot returned no image");
    const meta = JSON.parse(textOf(result));
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, file), Buffer.from(image.data, "base64"));
    return meta as { width: number; height: number; viewport: { width: number; height: number } };
  }

  /** The "Always allow" button in the overlay's closed shadow root, once the prompt shows. */
  async function alwaysAllowButton(pageUrl: string): Promise<{ x: number; y: number } | undefined> {
    const session = await cdp.sessionFor(pageUrl);
    const { root } = await cdp.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, session);
    const bar = findNode(root, (n) => hasClass(n, "bar") && hasClass(n, "asking"));
    const button = bar && findNode(bar, (n) => hasClass(n, "allow-always"));
    if (!button) return undefined;
    try {
      const { model } = await cdp.send<{ model: { border: number[] } }>("DOM.getBoxModel", { nodeId: button.nodeId }, session);
      const [x1, y1, , , x3, y3] = model.border as [number, number, number, number, number, number];
      return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
    } catch {
      return undefined;
    }
  }

  beforeAll(async () => {
    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=1280,900", "--force-device-scale-factor=1", "--remote-debugging-port=0"]);
    await browser.waitForReady();
    cdp = await CdpClient.connect(browser.profileDir);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "e2e", version: "0" });
    await client.connect(transport);
  });

  afterAll(async () => {
    // Collapse repeated polling calls so the log stays readable.
    const lines: string[] = [];
    for (const entry of log) {
      const key = entry.replace(/ -> .*$/, "");
      const last = lines.at(-1);
      if (last?.startsWith(key)) lines[lines.length - 1] = `${key} -> (repeated while polling)`;
      else lines.push(entry);
    }
    console.log(`tool calls:\n  ${lines.join("\n  ")}`);
    await client?.close();
    cdp?.close();
    await browser.dispose();
  });

  it("lists the browser tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["tab_create", "navigate", "screenshot", "read_page", "click", "scroll", "js"]),
    );
  });

  it("opens a Hermes tab and navigates to the site", async () => {
    const created = await json("tab_create", {});
    tabId = created.tab.id;
    const nav = await json("navigate", { tabId, url: SITE, timeoutMs: 45_000 });
    homeUrl = nav.tab.url;
    expect(new URL(homeUrl).hostname).toMatch(/presenton\.ai$/);
  });

  it("asks before the first action and runs it once the user clicks Always allow", async () => {
    const pending = callRaw("js", { tabId, code: "document.title" });
    const allow = await poll(() => alwaysAllowButton(homeUrl), (b) => b !== undefined, "the approval prompt");
    const session = await cdp.sessionFor(homeUrl);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, ...allow, button: "left", buttons: 1, clickCount: 1 }, session);
    }
    const result = await pending;
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(textOf(result)).toMatch(/presenton/i);
  });

  it("screenshots, reads the page, follows a top-nav link by ref, scrolls and screenshots again", async () => {
    const first = await screenshot("01-home.jpg");
    expect(first.width).toBeGreaterThan(600);

    const tree = textOf(await call("read_page", { tabId, filter: "interactive" }));
    writeFileSync(join(artifacts, "read_page-home.txt"), tree);
    const links = topNavLinks(tree);
    expect(links.length, tree.slice(0, 2000)).toBeGreaterThan(0);

    // A top-nav link to another page of the same site.
    const link = links.find((l) => l.url && new URL(l.url).origin === new URL(homeUrl).origin && l.url !== homeUrl);
    expect(link, `no same-site top-nav link in ${JSON.stringify(links)}`).toBeDefined();
    await call("click", { tabId, ref: link!.ref });
    const url = await poll(
      async () => (await json("tabs_list")).tabs.find((t: { id: number }) => t.id === tabId).url as string,
      (u) => u !== homeUrl,
      `the URL to change after clicking "${link!.name}"`,
    );
    console.log(`clicked "${link!.name}" [${link!.ref}] -> ${url}`);
    expect(url.replace(/\/$/, "")).toBe(link!.url!.replace(/\/$/, ""));

    // Let the new page render past its client-side loader (it shows a
    // full-screen spinner with nothing to scroll for a moment), then scroll.
    await poll(
      async () => Number((await json("js", { tabId, code: "document.documentElement.scrollHeight - innerHeight" })).output),
      (room) => room > 400,
      "the new page to render something to scroll",
    );
    await screenshot("02-after-nav.jpg");
    const scrollY = async () => Number((await json("js", { tabId, code: "Math.round(window.scrollY)" })).output);
    const before = await scrollY();
    await call("scroll", { tabId, x: 640, y: 450, deltaY: 800 });
    const after = await poll(scrollY, (v) => v > before, "the page to scroll", 5_000);
    console.log(`scrollY ${before} -> ${after}`);
    const last = await screenshot("03-after-scroll.jpg");
    expect(last.width).toBe(first.width);
  });
});
