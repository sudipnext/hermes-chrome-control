// The overlay, Pause and Stop end to end against headless Chrome for Testing:
// the pointer lands where the agent clicked (inside a closed shadow root,
// found over a separate DevTools connection with pierce), the agent's own
// screenshots carry no overlay pixels, and Pause / Stop from the control bar
// and the toolbar popup reach the MCP client. The window is 800x600 at
// devicePixelRatio 1, so screenshot pixels are CSS pixels.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";
import { decodePng, diffPixels } from "./png.js";

const PAGE = `<!doctype html>
<title>Overlay test</title>
<style>
  body { margin: 0; font: 16px sans-serif; background: #fff; }
  #btn { position: absolute; left: 200px; top: 150px; width: 120px; height: 40px; outline: none; }
</style>
<button id="btn">Press</button>
<script>window.clicks = 0; btn.addEventListener("click", () => window.clicks++);</script>`;

interface DomNode {
  nodeId: number;
  nodeName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: Array<DomNode & { shadowRootType?: string }>;
  nodeValue?: string;
}

function walk(node: DomNode, visit: (n: DomNode, shadowType?: string) => void, shadowType?: string): void {
  visit(node, shadowType);
  for (const child of node.children ?? []) walk(child, visit, shadowType);
  for (const root of node.shadowRoots ?? []) walk(root, visit, (root as { shadowRootType?: string }).shadowRootType);
}

const attr = (n: DomNode, name: string) => {
  const a = n.attributes ?? [];
  const i = a.indexOf(name);
  return i >= 0 && i % 2 === 0 ? a[i + 1] : undefined;
};

describe.skipIf(!chromeAvailable)("overlay, Pause and Stop against Chrome", () => {
  const browser = new TestBrowser("overlay");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let pageUrl: string;
  let popupUrl: string;
  let serverStderr = "";
  let tabId: number;

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  }
  const textOf = (r: CallToolResult) => (r.content[0]?.type === "text" ? r.content[0].text : "");
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    return JSON.parse(textOf(result));
  }
  async function screenshotPng() {
    const result = await callRaw("screenshot", { tabId, format: "png" });
    const [image, text] = result.content;
    if (result.isError || image?.type !== "image" || text?.type !== "text") {
      throw new Error(`screenshot failed: ${JSON.stringify(result.content).slice(0, 500)}`);
    }
    return { data: image.data, meta: JSON.parse(text.text) };
  }

  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 5_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (ok(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(50);
    }
  }

  /** The overlay as DevTools sees it, closed shadow root included. */
  async function overlay() {
    const session = await cdp.sessionFor(pageUrl);
    const { root } = await cdp.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, session);
    let host: DomNode | undefined;
    let shadowType: string | undefined;
    let pointer: DomNode | undefined;
    let bar: DomNode | undefined;
    let pause: DomNode | undefined;
    let stop: DomNode | undefined;
    let logo: DomNode | undefined;
    const texts: string[] = [];
    walk(root, (n, type) => {
      if (attr(n, "data-hermes-overlay") !== undefined) {
        host = n;
        shadowType = n.shadowRoots?.[0]?.shadowRootType;
      }
      if (!type) return;
      const cls = attr(n, "class") ?? "";
      if (/\bpointer\b/.test(cls)) pointer = n;
      if (/\bbar\b/.test(cls)) bar = n;
      if (/\bpause\b/.test(cls)) pause = n;
      if (/\bstop\b/.test(cls)) stop = n;
      if (/\blogo\b/.test(cls)) logo = n;
      if (n.nodeName === "#text" && n.nodeValue?.trim()) texts.push(n.nodeValue.trim());
    });
    const box = async (n: DomNode | undefined) => {
      if (!n) return undefined;
      const { model } = await cdp.send<{ model: { border: number[] } }>("DOM.getBoxModel", { nodeId: n.nodeId }, session);
      const [x1, y1, x2, , , y3] = model.border as [number, number, number, number, number, number];
      return { x: x1, y: y1, width: x2 - x1, height: y3 - y1 };
    };
    return { session, host, shadowType, pointer, bar, texts, box, pause, stop, logo };
  }

  /** Real mouse click through the test's own DevTools session (as a user would). */
  async function userClick(session: string, x: number, y: number) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1 }, session);
    }
  }

  const popup = <T = any>(expression: string) => cdp.evaluate<T>(popupUrl, expression);

  beforeAll(async () => {
    http = createServer((req, res) => {
      if (req.url === "/hang") return; // never answers: a navigation that stays in flight
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    pageUrl = `${origin}/overlay`;

    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=800,600", "--force-device-scale-factor=1", "--remote-debugging-port=0"]);
    await browser.waitForSocket();
    cdp = await CdpClient.connect(browser.profileDir);
    await cdp.approveSites([origin]);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);

    tabId = (await call("tab_create", { url: pageUrl })).tab.id;
    const { targetInfos } = await cdp.send<{ targetInfos: Array<{ type: string; url: string }> }>("Target.getTargets");
    const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.endsWith("/service-worker.js"));
    if (!worker) throw new Error(`no extension service worker: ${JSON.stringify(targetInfos)}`);
    popupUrl = new URL("popup.html", worker.url).href;
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    http?.closeAllConnections();
    await new Promise((r) => http?.close(r));
  });

  it("draws the agent pointer at the clicked CSS position inside a closed shadow root", async () => {
    await screenshotPng();
    const clicked = await call("click", { tabId, x: 260, y: 170 });
    expect(clicked).toMatchObject({ x: 260, y: 170 });
    expect(await cdp.evaluate(pageUrl, "window.clicks")).toBe(1);

    const o = await poll(overlay, (v) => v.pointer !== undefined, "the overlay");
    expect(o.shadowType).toBe("closed");
    expect(o.texts).toContain("Hermes is controlling this tab");
    expect(o.texts).toContain("Stop");
    // The page itself can't reach inside.
    expect(await cdp.evaluate(pageUrl, `document.querySelector("[data-hermes-overlay]").shadowRoot`)).toBeNull();
    // The arrow's tip sits at (3, 2) in the pointer's box; wait out the animation.
    const tip = await poll(
      async () => {
        const b = (await o.box(o.pointer))!;
        return { x: b.x + 3, y: b.y + 2 };
      },
      (t) => Math.abs(t.x - 260) <= 1 && Math.abs(t.y - 170) <= 1,
      "the pointer to reach the click",
    );
    expect(tip.x).toBeCloseTo(260, 0);
  });

  it("keeps the overlay out of read_page", async () => {
    const tree = textOf(await callRaw("read_page", { tabId }));
    expect(tree).toMatch(/button "Press"/);
    expect(tree).not.toMatch(/Hermes is controlling|"Stop"|"Pause"/);
  });

  it("shows the Hermes icon in the control bar, and the manifest icons load", async () => {
    const o = await overlay();
    expect(o.logo?.children?.map((c) => c.nodeName.toLowerCase())).toEqual(["svg"]);
    expect(await o.box(o.logo)).toMatchObject({ width: 16, height: 16 });

    // chrome://extensions isn't scriptable: check the files from an extension page.
    const icons = await cdp.inExtension<Record<string, string>>(`(async () => {
      const m = chrome.runtime.getManifest();
      const paths = { ...m.icons, ...Object.fromEntries(Object.entries(m.action.default_icon).map(([k, v]) => ["action" + k, v])) };
      for (const s of ["off-16", "off-32", "all-16", "all-32"]) paths[s] = "icons/" + s + ".png";
      const sizes = {};
      for (const [key, path] of Object.entries(paths)) {
        const bitmap = await createImageBitmap(await (await fetch(chrome.runtime.getURL(path))).blob());
        sizes[key] = path + " " + bitmap.width + "x" + bitmap.height;
      }
      return sizes;
    })()`);
    expect(icons).toEqual({
      16: "icons/icon-16.png 16x16",
      32: "icons/icon-32.png 32x32",
      48: "icons/icon-48.png 48x48",
      128: "icons/icon-128.png 128x128",
      action16: "icons/icon-16.png 16x16",
      action32: "icons/icon-32.png 32x32",
      "off-16": "icons/off-16.png 16x16",
      "off-32": "icons/off-32.png 32x32",
      "all-16": "icons/all-16.png 16x16",
      "all-32": "icons/all-32.png 32x32",
    });
  });

  it("leaves the overlay out of the agent's screenshots", async () => {
    const { session } = await overlay();
    const { data, meta } = await screenshotPng();
    expect(meta.scale).toBe(1);
    const clip = { x: 0, y: 0, width: meta.viewport.width, height: meta.viewport.height, scale: 1 };
    const capture = async () =>
      decodePng(
        (await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip, fromSurface: true }, session))
          .data,
      );
    const tool = decodePng(data);
    // The overlay is back after the tool's capture...
    const withOverlay = await capture();
    // ...and a capture with it hidden matches the tool's.
    const host = `document.querySelector("[data-hermes-overlay]")`;
    await cdp.evaluate(pageUrl, `${host}.style.setProperty("display", "none", "important")`);
    const hidden = await capture();
    await cdp.evaluate(pageUrl, `${host}.style.setProperty("display", "block", "important")`);

    expect(diffPixels(withOverlay, hidden)).toBeGreaterThan(500); // the bar and the pointer
    expect(diffPixels(tool, hidden)).toBe(0);
  });

  it("Pause from the control bar holds requests until Resume from the popup", async () => {
    const o = await overlay();
    const pauseBox = (await o.box(o.pause))!;
    await userClick(o.session, pauseBox.x + pauseBox.width / 2, pauseBox.y + pauseBox.height / 2);
    await cdp.send("Target.createTarget", { url: popupUrl, newWindow: true });
    await poll(() => popup("document.getElementById('status')?.textContent"), (t) => t === "Paused", "the popup to show Paused");
    expect(await popup("document.getElementById('pause').textContent")).toBe("Resume");

    let done = false;
    const held = call("click", { tabId, x: 260, y: 170 }).then((r) => ((done = true), r));
    await sleep(700);
    expect(done).toBe(false);
    expect(await cdp.evaluate(pageUrl, "window.clicks")).toBe(1);

    await popup("document.getElementById('pause').click()");
    await held;
    expect(await cdp.evaluate(pageUrl, "window.clicks")).toBe(2);
  });

  it("keeps the overlay out of read_page and find after the user clicked the control bar", async () => {
    // Chrome drops aria-hidden on the host while a control inside has focus:
    // a click on the bar (above) or the keyboard (here) can put it there.
    const o = await overlay();
    expect(o.bar).toBeDefined();
    expect((await o.box(o.bar))!.width).toBeGreaterThan(0); // the bar is visible
    const check = async () => {
      const tree = textOf(await callRaw("read_page", { tabId }));
      expect(tree).toMatch(/button "Press"/);
      expect(tree).not.toMatch(/Hermes is controlling|"Stop"|"Pause"|"Resume"|toolbar|image|img/);
      for (const query of ["Pause", "Stop", "Hermes"]) {
        expect(await call("find", { tabId, query })).toMatchObject({ total: 0 });
      }
    };
    await check();
    await cdp.send("DOM.focus", { nodeId: o.pause!.nodeId }, o.session);
    await check();
    await cdp.evaluate(pageUrl, "document.activeElement.blur()");
  });

  it("lets agent clicks on the control bar through to the page underneath", async () => {
    const o = await overlay();
    const barBox = (await o.box(o.bar))!;
    const x = barBox.x + barBox.width / 2;
    const y = barBox.y + barBox.height / 2;
    // A page button right under the bar.
    await cdp.evaluate(
      pageUrl,
      `(() => {
        const b = document.createElement("button");
        b.id = "under";
        b.textContent = "Under";
        b.style.cssText = "position:fixed;left:${x - 60}px;top:${y - 20}px;width:120px;height:40px";
        b.addEventListener("click", () => (window.underClicks = (window.underClicks ?? 0) + 1));
        document.body.appendChild(b);
      })()`,
    );
    await screenshotPng(); // fixes the screenshot frame (scale 1)
    await call("click", { tabId, x, y });
    expect(await cdp.evaluate(pageUrl, "window.underClicks")).toBe(1);
    // The click went through: the bar didn't pause.
    expect(await popup("document.getElementById('status')?.textContent")).toBe("Connected");
    // By ref as well.
    const tree = textOf(await callRaw("read_page", { tabId, filter: "interactive" }));
    const ref = /button "Under" \[(e\d+)\]/.exec(tree)?.[1];
    expect(ref, tree).toBeDefined();
    await call("click", { tabId, ref });
    expect(await cdp.evaluate(pageUrl, "window.underClicks")).toBe(2);
    // The user can still use the bar afterwards.
    const after = await overlay();
    const pauseBox = (await after.box(after.pause))!;
    await userClick(after.session, pauseBox.x + pauseBox.width / 2, pauseBox.y + pauseBox.height / 2);
    await poll(() => popup("document.getElementById('status')?.textContent"), (t) => t === "Paused", "Paused");
    await popup("document.getElementById('pause').click()");
    await poll(() => popup("document.getElementById('status')?.textContent"), (t) => t === "Connected", "Connected");
    await cdp.evaluate(pageUrl, `document.getElementById("under").remove()`);
  });

  it("Stop from the popup fails in-flight and next calls with 'stopped by user' and detaches the debugger", async () => {
    await poll(() => popup("document.getElementById('status')?.textContent"), (t) => t === "Connected", "Connected");
    // The controlled tab is listed, with the debugger attached.
    await poll(() => popup("document.querySelectorAll('#tabs .badge').length"), (n) => n === 1, "the attached tab");

    const inFlight = callRaw("navigate", { tabId, url: `${origin}/hang`, timeoutMs: 30_000 });
    await sleep(500);
    await popup("document.getElementById('stop').click()");

    const stopped = await inFlight;
    expect(stopped.isError).toBe(true);
    expect(textOf(stopped)).toMatch(/^stopped by user.*\[stopped_by_user\]/s);

    const next = await callRaw("screenshot", { tabId });
    expect(next.isError).toBe(true);
    expect(textOf(next)).toMatch(/stopped by user.*\[stopped_by_user\]/s);

    // chrome.debugger has nothing attached to the tab any more.
    const detachError = await popup<string>(
      `chrome.debugger.detach({ tabId: ${tabId} }).then(() => "detached", (e) => e.message)`,
    );
    expect(detachError).toMatch(/not attached/i);

    // Reported once; the agent can carry on when asked to. The /hang
    // navigation is still pending: the screenshot stops it rather than hanging.
    const after = await screenshotPng();
    expect(after.meta.tabId).toBe(tabId);
  });
});
