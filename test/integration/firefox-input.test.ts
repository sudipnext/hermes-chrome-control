// Firefox page reading and synthetic input end to end, through the real MCP
// server (`browser: "firefox"`): the Chrome input/page/safety scenarios on
// the same kind of test pages, a React-style controlled input, dialogs,
// and the errors synthetic input gives where it can't work. Page state is
// read over WebDriver BiDi (script.evaluate in the page).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpServerEntry, sleep } from "./harness.js";
import { TestFirefox, firefoxAvailable } from "./firefox.js";

const INPUT_PAGE = `<!doctype html>
<title>Input test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #btn { position: absolute; left: 20px; top: 20px; width: 120px; height: 40px; }
  #f { position: absolute; left: 20px; top: 80px; }
  #inp { width: 200px; height: 30px; }
  #scroller { position: absolute; left: 20px; top: 140px; width: 200px; height: 100px; overflow: auto; }
  #scroller div { height: 1000px; }
  #drag { position: absolute; left: 300px; top: 20px; width: 50px; height: 50px; background: red; }
  #pw { position: absolute; left: 20px; top: 260px; }
  #file { position: absolute; left: 20px; top: 300px; }
  #ask { position: absolute; left: 20px; top: 340px; }
  #ce { position: absolute; left: 400px; top: 140px; width: 200px; height: 40px; border: 1px solid; }
</style>
<button id="btn">Press</button>
<form id="f"><input id="inp" autocomplete="off"></form>
<div id="scroller"><div>tall</div></div>
<div id="drag"></div>
<input id="pw" type="password">
<input id="file" type="file">
<button id="ask" onclick="state.confirmed = confirm('Really?')">Ask</button>
<div id="ce" contenteditable="true"></div>
<script>
  window.state = { clicks: 0, dblclicks: 0, contextmenus: 0, submitted: null, keys: [], drag: null, confirmed: null, trusted: null };
  btn.addEventListener("click", (e) => { state.clicks++; state.trusted = e.isTrusted; });
  btn.addEventListener("dblclick", () => state.dblclicks++);
  btn.addEventListener("contextmenu", (e) => { e.preventDefault(); state.contextmenus++; });
  f.addEventListener("submit", (e) => { e.preventDefault(); state.submitted = inp.value; });
  inp.addEventListener("keydown", (e) => state.keys.push((e.ctrlKey ? "ctrl+" : "") + e.key));
  let start = null;
  drag.addEventListener("mousedown", (e) => {
    start = { x: e.clientX, y: e.clientY, left: drag.offsetLeft, top: drag.offsetTop };
  });
  addEventListener("mousemove", (e) => {
    if (!start) return;
    drag.style.left = start.left + e.clientX - start.x + "px";
    drag.style.top = start.top + e.clientY - start.y + "px";
  });
  addEventListener("mouseup", () => {
    if (start) state.drag = { left: drag.offsetLeft, top: drag.offsetTop };
    start = null;
  });
</script>`;

const READ_PAGE = (otherOrigin: string) => `<!doctype html>
<title>Read test</title>
<header><nav aria-label="Main"><a href="/read?about">About</a> <a href="/next">Pricing</a></nav></header>
<main>
  <h1>Reading fixture</h1>
  <p>Some <strong>visible</strong> text.</p>
  <button id="go" onclick="window.went = (window.went || 0) + 1">Go</button>
  <button aria-label="Close dialog">X</button>
  <button style="display:none">Hidden button</button>
  <button style="width:0;height:0;padding:0;border:0;overflow:hidden">Zero</button>
  <label for="email">Email</label> <input id="email" type="email" value="a@b.c">
  <label><input id="agree" type="checkbox"> I agree</label>
  <select id="color"><option value="r">Red</option><option value="g">Green</option></select>
  <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="A pixel" width="10" height="10">
  <iframe src="/frame" title="Same origin" width="300" height="80"></iframe>
  <iframe src="${otherOrigin}/frame" title="Other origin" width="300" height="80"></iframe>
  ${Array.from({ length: 40 }, (_, i) => `<p>Filler paragraph number ${i} with some words.</p>`).join("\n")}
</main>`;

const FRAME_PAGE = `<!doctype html><title>Frame</title><button onclick="parent.frameClicks = (parent.frameClicks || 0) + 1">Inside frame</button>`;

// React's controlled inputs track the value they last rendered through an
// own-property `value` setter on the element; an input event whose value
// matches the tracked one is ignored. This mirrors that logic (no React
// needed): assigning el.value updates the tracker (the change is lost),
// the native setter doesn't (the change is seen).
const REACT_PAGE = `<!doctype html>
<title>React-style controlled input</title>
<label for="name">Name</label> <input id="name">
<p id="out"></p>
<script>
  window.reactState = "";
  const el = document.getElementById("name");
  const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  let tracked = "";
  Object.defineProperty(el, "value", {
    configurable: true,
    get() { return proto.get.call(this); },
    set(v) { tracked = String(v); proto.set.call(this, v); },
  });
  el.addEventListener("input", () => {
    const now = proto.get.call(el);
    if (now === tracked) return; // React: no change
    tracked = now;
    window.reactState = now;
    document.getElementById("out").textContent = "Hello " + now;
    el.value = now; // re-render with the state
  });
</script>`;

function textOf(r: CallToolResult): string {
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

describe.skipIf(!firefoxAvailable)("Firefox read_page and synthetic input", () => {
  const firefox = new TestFirefox("input");
  let server: Server;
  let origin = "";
  let otherOrigin = "";
  let client: Client;
  let stderr = "";
  let tabId = 0;
  let scale = 1;

  async function callRaw(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    return (await client.callTool({ name, arguments: { browser: "firefox", tabId, ...args } }, undefined, { timeout: 120_000 })) as CallToolResult;
  }
  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = await callRaw(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r)}\n${stderr}`);
    const first = r.content[0];
    return first?.type === "text" ? JSON.parse(first.text) : r;
  }
  async function callError(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const r = await callRaw(name, args);
    expect(r.isError, textOf(r)).toBe(true);
    return textOf(r);
  }
  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = await read().catch(() => undefined as T);
      if (ok(v)) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last ${JSON.stringify(v)}`);
      await sleep(100);
    }
  }
  let url = "";
  const page = <T = any>(expression: string) => firefox.bidi!.evaluate(url, expression) as Promise<T>;

  /** Navigate the tab, approving the site through the control bar the first time. */
  async function open(path: string): Promise<void> {
    url = `${origin}${path}`;
    await call("navigate", { url });
  }

  /** Centre of an element, in screenshot pixels. */
  async function centre(selector: string): Promise<{ x: number; y: number }> {
    const r = await page<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    return { x: Math.round(r.x * scale), y: Math.round(r.y * scale) };
  }

  async function readPage(args: Record<string, unknown> = {}): Promise<string> {
    const r = await callRaw("read_page", args);
    if (r.isError) throw new Error(`read_page failed: ${textOf(r)}\n${stderr}`);
    return textOf(r);
  }

  function refOf(tree: string, pattern: RegExp): string {
    const line = tree.split("\n").find((l) => pattern.test(l));
    const ref = line && /\[(e\d+)\]/.exec(line)?.[1];
    if (!ref) throw new Error(`no ref for ${pattern} in\n${tree}`);
    return ref;
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/input") res.end(INPUT_PAGE);
      else if (path === "/read") res.end(READ_PAGE(otherOrigin));
      else if (path === "/frame") res.end(FRAME_PAGE);
      else if (path === "/react") res.end(REACT_PAGE);
      else res.end(`<!doctype html><title>Page ${path}</title><h1>${path}</h1>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    otherOrigin = `http://localhost:${port}`;

    const install = firefox.install();
    expect(install.status, install.stderr).toBe(0);
    // Synthetic input only: the host doesn't look for WebDriver BiDi (the
    // trusted mode has its own suite, firefox-trusted.test.ts).
    await firefox.launch({ env: { HERMES_CHROME_CONTROL_BIDI: "off" } });
    await firefox.waitForReady();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_CHROME_CONTROL_SOCKET_FIREFOX: firefox.socketPath, HERMES_CHROME_CONTROL_SOCKET_CHROME: `${firefox.socketPath}.none` },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (stderr += d));
    client = new Client({ name: "firefox-input-test", version: "0" });
    await client.connect(transport);

    url = `${origin}/input`;
    tabId = (await call("tab_create", { url })).tab.id;
    // The first action asks; "Always allow this site" covers the rest of the run.
    const shot = await callRaw("screenshot");
    scale = JSON.parse(textOf({ content: shot.content.filter((c) => c.type === "text") } as CallToolResult)).scale;
    const running = callRaw("mouse_move", { x: 1, y: 1 });
    const always = await poll(() => firefox.bidi!.barButton(url, "allow-always"), (b) => b !== undefined, "the approval prompt");
    await firefox.bidi!.click(url, always!);
    const moved = await running;
    expect(moved.isError, textOf(moved)).toBeFalsy();
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await firefox.dispose();
    server?.close();
  });

  it("clicks, double-clicks and right-clicks with synthetic events", async () => {
    const at = await centre("#btn");
    const clicked = await call("click", at);
    expect(clicked).toMatchObject({ tabId, inputMode: "synthetic" });
    expect(clicked.x).toBeCloseTo(80, 0);
    expect(clicked.y).toBeCloseTo(40, 0);
    expect(await page("state")).toMatchObject({ clicks: 1, trusted: false });
    await call("click", { ...at, clickCount: 2 });
    expect(await page("({ clicks: state.clicks, dblclicks: state.dblclicks })")).toEqual({ clicks: 3, dblclicks: 1 });
    await call("click", { ...at, button: "right" });
    expect(await page("state.contextmenus")).toBe(1);
  });

  it("types into the input, replaces it with ctrl+a, and submits with Enter", async () => {
    await call("click", await centre("#inp"));
    expect(await page("document.activeElement.id")).toBe("inp");
    expect(await call("type", { text: "hello" })).toMatchObject({ inputMode: "synthetic" });
    expect(await page("inp.value")).toBe("hello");
    await call("key", { keys: "ctrl+a" });
    await call("type", { text: "world" });
    expect(await page("inp.value")).toBe("world");
    await call("key", { keys: "shift+Home Backspace" });
    expect(await page("inp.value")).toBe("");
    await call("type", { text: "done" });
    await call("key", { keys: "Enter" });
    expect(await page("state.submitted")).toBe("done");
    expect(await page("state.keys")).toEqual(["ctrl+Control", "ctrl+a", "Shift", "Home", "Backspace", "Enter"]);
  });

  it("types into a contenteditable", async () => {
    await call("click", await centre("#ce"));
    await call("type", { text: "rich text" });
    expect(await page("ce.textContent")).toBe("rich text");
  });

  it("scrolls the div under the pointer", async () => {
    await call("scroll", { ...(await centre("#scroller")), deltaY: 300 });
    expect(await poll(() => page<number>("scroller.scrollTop"), (v) => v > 0, "the div to scroll")).toBeGreaterThan(0);
    expect(await page("document.scrollingElement.scrollTop")).toBe(0);
  });

  it("drags an element", async () => {
    const from = await centre("#drag");
    const to = { x: from.x + Math.round(100 * scale), y: from.y + Math.round(50 * scale) };
    await call("drag", { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, steps: 5 });
    const moved = await page<{ left: number; top: number }>("state.drag");
    expect(moved.left).toBeGreaterThanOrEqual(399);
    expect(moved.left).toBeLessThanOrEqual(401);
    expect(moved.top).toBeGreaterThanOrEqual(69);
    expect(moved.top).toBeLessThanOrEqual(71);
  });

  it("mouse_move hovers", async () => {
    await page(`(window.hovered = false, btn.addEventListener("mouseenter", () => (window.hovered = true)), 1)`);
    await call("mouse_move", { x: 1, y: 1 });
    await call("mouse_move", await centre("#btn"));
    expect(await page("window.hovered")).toBe(true);
  });

  it("refuses to type into a password field", async () => {
    await call("click", await centre("#pw"));
    expect(await callError("type", { text: "secret" })).toMatch(/password field.*\[sensitive_field\]/s);
    expect(await callError("key", { keys: "a" })).toMatch(/\[sensitive_field\]/);
    expect(await page("pw.value")).toBe("");
  });

  it("rejects a file chooser with untrusted_input_rejected", async () => {
    expect(await callError("click", await centre("#file"))).toMatch(/file chooser.*Chrome.*\[untrusted_input_rejected\]/s);
  });

  it("reports dialogs without blocking; the dialog tool sets the next answer", async () => {
    const at = await centre("#ask");
    const first = await callRaw("click", at);
    expect(first.isError, textOf(first)).toBeFalsy();
    expect(textOf(first)).toMatch(/JavaScript confirm opened in tab \d+: "Really\?".*Firefox didn't block the page: it was dismissed/s);
    expect(await page("state.confirmed")).toBe(false);
    const handled = await call("dialog", { action: "accept" });
    expect(handled).toMatchObject({ armed: true, handled: { type: "confirm", message: "Really?", answered: "dismissed" } });
    const second = await callRaw("click", at);
    expect(textOf(second)).toMatch(/it was accepted/);
    expect(await page("state.confirmed")).toBe(true);
    await call("dialog", { action: "accept" });
    // Nothing open: the answer is set for the next one only.
    expect(await call("dialog", { action: "dismiss" })).toMatchObject({ armed: true });
    expect(textOf(await callRaw("tabs_list", { tabId: undefined }))).not.toMatch(/JavaScript confirm/);
  });

  let tree = "";

  it("reads the page as a compact tree with refs", async () => {
    await open("/read");
    tree = await readPage();
    expect(tree).toMatch(new RegExp(`^Page: Read test\nURL: ${url.replace(/[.?]/g, "\\$&")}\n\\(tab ${tabId}, \\d+ refs, 1 frame\\(s\\) not expanded\\)`));
    expect(tree).toMatch(/navigation "Main" \[e\d+\]/);
    expect(tree).toMatch(/link "Pricing" \[e\d+\] url=http:\/\/127\.0\.0\.1:\d+\/next/);
    expect(tree).toMatch(/heading "Reading fixture" level=1/);
    expect(tree).toMatch(/button "Go" \[e\d+\]/);
    expect(tree).toMatch(/button "Close dialog" \[e\d+\]/);
    expect(tree).toMatch(/textbox "Email" \[e\d+\] value="a@b\.c"/);
    expect(tree).toMatch(/checkbox "I agree" \[e\d+\]/);
    expect(tree).toMatch(/combobox \[e\d+\].*options=\["Red", "Green"\]/);
    expect(tree).toMatch(/img "A pixel"/);
    // Same-origin frame expanded, cross-origin one marked.
    expect(tree).toMatch(/button "Inside frame" \[e\d+\]/);
    expect(tree).toMatch(/Iframe "Other origin".*not expanded/);
    // Hidden and zero-size controls are left out, and so is the overlay.
    expect(tree).not.toMatch(/Hidden button|Zero/);
    expect(tree).not.toMatch(/Hermes is controlling|Allow once|Stop/);
  });

  it("filters to interactive nodes and truncates at max_chars", async () => {
    const interactive = await readPage({ filter: "interactive" });
    expect(interactive).toMatch(/button "Go"/);
    expect(interactive).not.toMatch(/Filler paragraph/);
    const cut = await readPage({ max_chars: 300 });
    expect(cut).toMatch(/truncated/);
    expect(cut.length).toBeLessThan(600);
    tree = await readPage();
  });

  it("finds nodes and clicks by ref, also inside a same-origin frame", async () => {
    const found = await call("find", { query: "go", role: "button" });
    expect(found.matches[0].line).toMatch(/button "Go"/);
    const clicked = await call("click", { ref: found.matches[0].ref });
    expect(clicked).toMatchObject({ ref: found.matches[0].ref, inputMode: "synthetic" });
    expect(await page("window.went")).toBe(1);
    await call("click", { ref: refOf(tree, /button "Inside frame"/) });
    expect(await page("window.frameClicks")).toBe(1);
  });

  it("form_input sets a select and a checkbox", async () => {
    expect(await call("form_input", { ref: refOf(tree, /combobox/), value: "Green" })).toMatchObject({ value: "g", inputMode: "synthetic" });
    expect(await page("color.value")).toBe("g");
    expect(await call("form_input", { ref: refOf(tree, /checkbox "I agree"/), value: true })).toMatchObject({ checked: true });
    expect(await page("agree.checked")).toBe(true);
    expect(await callError("form_input", { ref: "e999", value: "x" })).toMatch(/unknown ref e999.*\[invalid_params\]/s);
  });

  it("refs go stale after navigation", async () => {
    const pricing = refOf(tree, /link "Pricing"/);
    await call("click", { ref: pricing });
    url = `${origin}/next`;
    await poll(async () => (await call("tabs_list", { tabId: undefined })).tabs[0].url, (u) => u === url, "the navigation");
    expect(await callError("click", { ref: pricing })).toMatch(/stale.*\[stale_ref\]/s);
  });

  it("updates a React-style controlled input when typing by ref", async () => {
    await open("/react");
    const t = await readPage();
    await call("type", { ref: refOf(t, /textbox "Name"/), text: "Ada" });
    expect(await page("window.reactState")).toBe("Ada");
    expect(await page("document.getElementById('out').textContent")).toBe("Hello Ada");
  });
});
