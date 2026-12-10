// Page reading end to end: read_page refs, find, get_text, and click / type /
// scroll / form_input by ref against a local page with a form, a select, a
// hidden button, a same-origin iframe and a cross-origin one, in headless
// Chrome for Testing at devicePixelRatio 2. Page state is checked over a
// separate DevTools connection.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";

const CHILD = `<!doctype html><title>child</title>
<button id="inner" onclick="window.innerClicks = (window.innerClicks || 0) + 1">Inner button</button>`;

const page = (port: number) => `<!doctype html>
<title>Page test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  iframe { width: 300px; height: 80px; border: 0; display: block; }
  #scroller { width: 200px; height: 80px; overflow: auto; }
  #scroller div { height: 1000px; }
</style>
<header><nav><a href="/other">Other page</a></nav></header>
<main>
  <h1>Signup form</h1>
  <p>Please fill in the form below to create your account.</p>
  <form id="f" aria-label="Signup">
    <label>Name <input id="name" autocomplete="off"></label>
    <label for="color">Color</label>
    <select id="color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>
    <label><input type="checkbox" id="agree"> Agree to terms</label>
    <label><input type="radio" name="size" id="small" value="s"> Small</label>
    <label><input type="radio" name="size" id="large" value="l"> Large</label>
    <textarea id="notes" aria-label="Notes"></textarea>
    <button id="go" type="button">Go</button>
    <button id="hidden" type="button" style="display:none">Hidden button</button>
    <button id="invisible" type="button" style="visibility:hidden">Invisible button</button>
    <button id="zero" type="button" style="width:0;height:0;padding:0;border:0;overflow:hidden">Zero button</button>
  </form>
  <div id="scroller" tabindex="0" aria-label="Scroll box"><div>tall</div></div>
  <iframe id="same" src="/child"></iframe>
  <iframe id="cross" src="http://localhost:${port}/child"></iframe>
  <div style="height: 1500px"></div>
  <button id="far" type="button">Far button</button>
</main>
<script>
  window.state = { go: 0, far: 0, changes: [] };
  go.addEventListener("click", () => state.go++);
  far.addEventListener("click", () => state.far++);
  for (const el of [color, agree, small, large, notes]) el.addEventListener("change", () => state.changes.push(el.id));
</script>`;

const OTHER = `<!doctype html><title>Other</title><button>Other button</button>`;

describe.skipIf(!chromeAvailable)("page reading and refs against Chrome", () => {
  const browser = new TestBrowser("page");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let pageUrl: string;
  let serverStderr = "";
  let tree = "";

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  }

  function textOf(result: CallToolResult): string {
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
  }

  async function callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const result = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    return textOf(result);
  }

  const call = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(await callText(name, args));
  const evaluate = <T = any>(expression: string) => cdp.evaluate<T>(pageUrl, expression);

  /** The ref on the line for `role "name"`. */
  function refFor(role: string, name: string, from = tree): string {
    const line = from.split("\n").find((l) => l.includes(`- ${role} ${JSON.stringify(name)} [`));
    const ref = line?.match(/\[(e\d+)\]/)?.[1];
    if (!ref) throw new Error(`no ref for ${role} "${name}" in:\n${from}`);
    return ref;
  }

  beforeAll(async () => {
    http = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const port = (http.address() as AddressInfo).port;
      res.end(req.url === "/child" ? CHILD : req.url === "/other" ? OTHER : page(port));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    pageUrl = `${origin}/form`;

    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=1000,700", "--force-device-scale-factor=2", "--remote-debugging-port=0"]);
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

    await call("tab_create", { url: pageUrl });
    // Let both iframes finish loading.
    for (let i = 0; i < 50 && !(await evaluate<boolean>("same.contentDocument?.readyState === 'complete'")); i++) {
      await sleep(100);
    }
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("read_page returns a compact tree with refs, skipping hidden elements", async () => {
    tree = await callText("read_page");
    expect(tree).toMatch(/^Page: Page test\nURL: http:\/\/127\.0\.0\.1:\d+\/form\n\(tab \d+, \d+ refs, 1 frame\(s\) not expanded\)\n\n/);
    expect(tree).toContain('- RootWebArea "Page test"');
    expect(tree).toMatch(/- main \[e\d+\]/);
    expect(tree).toContain('- heading "Signup form" level=1');
    expect(tree).toMatch(/- form "Signup" \[e\d+\]/);
    expect(tree).toMatch(/- combobox "Color" \[e\d+\] value="Red" options=\["Red", "Green", "Blue"\]/);
    expect(tree).toMatch(/- checkbox "Agree to terms" \[e\d+\]/);
    expect(tree).toMatch(/- button "Far button" \[e\d+\] offscreen/);
    expect(tree).toContain('text "Please fill in the form below to create your account."');
    for (const hidden of ["Hidden button", "Invisible button", "Zero button"]) expect(tree).not.toContain(hidden);
    // The same-origin iframe is expanded; the cross-origin one is marked.
    expect(tree).toMatch(/- Iframe\n\s+- RootWebArea "child"\n\s+- button "Inner button" \[e\d+\]/);
    expect(tree).toMatch(/- Iframe \(frame not expanded[^)]*\)/);
    refFor("textbox", "Name");
    refFor("button", "Go");
  });

  it("the interactive filter drops plain text but keeps the same refs", async () => {
    const interactive = await callText("read_page", { filter: "interactive" });
    expect(interactive).not.toContain("Please fill in");
    expect(refFor("button", "Go", interactive)).toBe(refFor("button", "Go"));
    expect(refFor("textbox", "Name", interactive)).toBe(refFor("textbox", "Name"));
    tree = interactive;
  });

  it("truncates at max_chars with a note", async () => {
    const short = await callText("read_page", { max_chars: 300 });
    const body = short.slice(short.indexOf("\n\n") + 2);
    const lines = body.split("\n");
    expect(lines.at(-1)).toMatch(/^… truncated: showing \d+ of \d+ lines/);
    expect(lines.slice(0, -1).join("\n").length).toBeLessThanOrEqual(300);
    tree = await callText("read_page"); // fresh refs for the rest
  });

  it("clicks and types by ref", async () => {
    const clicked = await call("click", { ref: refFor("button", "Go") });
    expect(clicked.ref).toBe(refFor("button", "Go"));
    expect(await evaluate("state.go")).toBe(1);

    await call("type", { ref: refFor("textbox", "Name"), text: "Ada" });
    expect(await evaluate("document.activeElement.id")).toBe("name");
    expect(await evaluate("document.getElementById('name').value")).toBe("Ada");
  });

  it("form_input sets a select, a checkbox, a radio and a textarea", async () => {
    expect(await call("form_input", { ref: refFor("combobox", "Color"), value: "Green" })).toMatchObject({ value: "g" });
    expect(await call("form_input", { ref: refFor("checkbox", "Agree to terms"), value: true })).toMatchObject({
      checked: true,
    });
    expect(await call("form_input", { ref: refFor("radio", "Large"), value: true })).toMatchObject({ checked: true });
    expect(await call("form_input", { ref: refFor("textbox", "Notes"), value: "line 1\nline 2" })).toMatchObject({
      value: "line 1\nline 2",
    });
    expect(
      await evaluate("({ color: color.value, agree: agree.checked, large: large.checked, notes: notes.value, changes: state.changes })"),
    ).toEqual({ color: "g", agree: true, large: true, notes: "line 1\nline 2", changes: ["color", "agree", "large", "notes"] });

    const bad = await callRaw("form_input", { ref: refFor("combobox", "Color"), value: "Purple" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/no option "Purple"; options: "Red", "Green", "Blue" \[invalid_params\]/);
    const notControl = await callRaw("form_input", { ref: refFor("button", "Go"), value: "x" });
    expect(textOf(notControl)).toMatch(/not <button type=button>; use click or type instead/);
  });

  it("clicks a button inside the same-origin iframe by ref", async () => {
    await call("click", { ref: refFor("button", "Inner button") });
    expect(await evaluate("same.contentWindow.innerClicks")).toBe(1);
  });

  it("scrolls an element into view before clicking it, and scrolls by ref", async () => {
    expect(await evaluate("document.scrollingElement.scrollTop")).toBe(0);
    await call("click", { ref: refFor("button", "Far button") });
    expect(await evaluate("state.far")).toBe(1);
    expect(await evaluate<number>("document.scrollingElement.scrollTop")).toBeGreaterThan(0);

    await call("scroll", { ref: (await call("find", { query: "Scroll box" })).matches[0].ref, deltaY: 200 });
    let top = 0;
    for (let i = 0; i < 50 && !(top > 0); i++) {
      top = await evaluate<number>("scroller.scrollTop");
      if (!(top > 0)) await sleep(50);
    }
    expect(top).toBeGreaterThan(0);
  });

  it("find returns refs for text and role queries", async () => {
    const go = await call("find", { query: "go", role: "button" });
    expect(go.matches).toEqual([{ ref: refFor("button", "Go"), line: `button "Go" [${refFor("button", "Go")}]` }]);
    const text = await call("find", { query: "create your account" });
    expect(text.matches[0]).toMatchObject({ within: expect.stringMatching(/^e\d+$/), line: expect.stringContaining("text ") });
    expect((await call("find", { role: "radio" })).total).toBe(2);
  });

  it("get_text returns the main text", async () => {
    const text = await callText("get_text");
    expect(text).toMatch(/^Page: Page test\nURL: .*\/form\n\(tab \d+, text of main\)\n\n/);
    expect(text).toContain("Signup form");
    expect(text).toContain("Please fill in the form below to create your account.");
  });

  it("a ref after navigation fails with stale_ref until the next read_page", async () => {
    const goRef = refFor("button", "Go");
    await evaluate("document.getElementById('go').remove()");
    const removed = await callRaw("click", { ref: goRef });
    expect(textOf(removed)).toMatch(/element e\d+ \(button "Go"\) is no longer in the page.*\[stale_ref\]/);

    await call("navigate", { url: `${origin}/other` });
    const stale = await callRaw("click", { ref: goRef });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toMatch(/stale: the page navigated .* Call read_page again .*\[stale_ref\]/);
    const staleFind = await callRaw("find", { query: "go" });
    expect(textOf(staleFind)).toMatch(/\[stale_ref\]/);

    const fresh = await callText("read_page");
    expect(fresh).toContain('button "Other button"');
    expect((await callRaw("click", { ref: refFor("button", "Other button", fresh) })).isError).toBeFalsy();
    const unknown = await callRaw("click", { ref: "e999" });
    expect(textOf(unknown)).toMatch(/unknown ref e999.*\[invalid_params\]/);
  });
});
