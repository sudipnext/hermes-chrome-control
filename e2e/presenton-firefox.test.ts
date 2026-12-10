// Opt-in end-to-end check against a real site in Firefox (`npm run
// e2e:firefox`, not part of `npm test`; needs network access): the same agent
// flow as presenton.test.ts, with the Firefox build loaded over WebDriver BiDi
// and synthetic input. Open a Hermes tab, navigate, approve the site by
// clicking "Always allow" in the control bar, screenshot, read the page,
// click a top-nav link by ref, check the URL changed, scroll, screenshot.
// Screenshots land in e2e/artifacts/firefox-* (gitignored).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpServerEntry, repoRoot, sleep } from "../test/integration/harness.js";
import { TestFirefox, firefoxAvailable } from "../test/integration/firefox.js";
import { topNavLinks } from "./nav.js";

const SITE = process.env.E2E_SITE ?? "https://presenton.ai";
const artifacts = join(repoRoot, "e2e/artifacts");

describe.skipIf(!firefoxAvailable)(`Firefox agent flow on ${SITE}`, () => {
  const firefox = new TestFirefox("e2e");
  let client: Client;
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
    const result = (await client.callTool({ name, arguments: { browser: "firefox", ...args } }, undefined, { timeout: 120_000 })) as CallToolResult;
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
      const value = await read().catch(() => undefined as T);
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
    writeFileSync(join(artifacts, `firefox-${file}`), Buffer.from(image.data, "base64"));
    return meta as { width: number; height: number; viewport: { width: number; height: number } };
  }

  beforeAll(async () => {
    const install = firefox.install();
    expect(install.status, install.stderr).toBe(0);
    await firefox.launch();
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
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "e2e-firefox", version: "0" });
    await client.connect(transport);
  }, 120_000);

  afterAll(async () => {
    const lines: string[] = [];
    for (const entry of log) {
      const key = entry.replace(/ -> .*$/, "");
      const last = lines.at(-1);
      if (last?.startsWith(key)) lines[lines.length - 1] = `${key} -> (repeated while polling)`;
      else lines.push(entry);
    }
    console.log(`tool calls:\n  ${lines.join("\n  ")}`);
    await client?.close();
    await firefox.dispose();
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
    const allow = await poll(() => firefox.bidi!.barButton(homeUrl, "allow-always"), (b) => b !== undefined, "the approval prompt");
    await firefox.bidi!.click(homeUrl, allow!);
    const result = await pending;
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(textOf(result)).toMatch(/presenton/i);
  });

  it("screenshots, reads the page, follows a top-nav link by ref, scrolls and screenshots again", async () => {
    const first = await screenshot("01-home.jpg");
    expect(first.width).toBeGreaterThan(600);

    const tree = textOf(await call("read_page", { tabId, filter: "interactive" }));
    writeFileSync(join(artifacts, "firefox-read_page-home.txt"), tree);
    const links = topNavLinks(tree);
    expect(links.length, tree.slice(0, 2000)).toBeGreaterThan(0);

    const link = links.find((l) => l.url && new URL(l.url).origin === new URL(homeUrl).origin && l.url !== homeUrl);
    expect(link, `no same-site top-nav link in ${JSON.stringify(links)}`).toBeDefined();
    const clicked = await json("click", { tabId, ref: link!.ref });
    expect(clicked.inputMode).toBe("synthetic");
    const url = await poll(
      async () => (await json("tabs_list")).tabs.find((t: { id: number }) => t.id === tabId).url as string,
      (u) => u !== homeUrl,
      `the URL to change after clicking "${link!.name}"`,
    );
    console.log(`clicked "${link!.name}" [${link!.ref}] -> ${url}`);
    expect(url.replace(/\/$/, "")).toBe(link!.url!.replace(/\/$/, ""));

    await poll(
      async () => Number((await json("js", { tabId, code: "document.documentElement.scrollHeight - innerHeight" })).output),
      (room) => room > 400,
      "the new page to render something to scroll",
    );
    await screenshot("02-after-nav.jpg");
    const scrollY = async () => Number((await json("js", { tabId, code: "Math.round(window.scrollY)" })).output);
    const before = await scrollY();
    const at = { x: Math.round(first.width / 2), y: Math.round(first.height / 2) };
    await call("scroll", { tabId, ...at, deltaY: 800 });
    const after = await poll(scrollY, (v) => v > before, "the page to scroll", 5_000);
    console.log(`scrollY ${before} -> ${after}`);
    const last = await screenshot("03-after-scroll.jpg");
    expect(last.width).toBe(first.width);
  });
});
