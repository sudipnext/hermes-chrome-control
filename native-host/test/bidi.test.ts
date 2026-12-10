import { describe, expect, it } from "vitest";
import { ErrorCodes, MethodError } from "@hermes-chrome-control/shared";
import {
  TrustedInput,
  bidiEnabledInPrefs,
  discoverEndpoints,
  isFirefoxMain,
  type DiscoveryEnv,
  type ProcessInfo,
} from "../src/bidi.js";

function env(over: Partial<DiscoveryEnv> & { files?: Record<string, string>; dirs?: Record<string, string[]> } = {}): DiscoveryEnv {
  const files = over.files ?? {};
  const dirs = over.dirs ?? {};
  return {
    env: {},
    home: "/home/u",
    platform: "linux",
    ppid: 100,
    readFile: (p) => files[p],
    listDir: (p) => dirs[p] ?? [],
    processes: () => [],
    openFiles: () => [],
    ...over,
  };
}

const ff = (pid: number, ppid: number, ...args: string[]): ProcessInfo => ({ pid, ppid, argv: ["/usr/lib/firefox/firefox", ...args] });

describe("discoverEndpoints", () => {
  it("is empty when turned off, and uses an explicit port or URL", () => {
    expect(discoverEndpoints(env({ env: { HERMES_CHROME_CONTROL_BIDI: "off" } }))).toEqual([]);
    expect(discoverEndpoints(env({ env: { HERMES_CHROME_CONTROL_BIDI: "9333" } }))).toEqual(["ws://127.0.0.1:9333/session"]);
    expect(discoverEndpoints(env({ env: { HERMES_CHROME_CONTROL_BIDI: "ws://[::1]:9000" } }))).toEqual(["ws://[::1]:9000/session"]);
  });

  it("prefers the parent Firefox's WebDriverBiDiServer.json, then its flag, then the default port", () => {
    const d = env({
      processes: () => [ff(100, 1, "--profile", "/p/a", "--remote-debugging-port", "0"), ff(200, 1, "--remote-debugging-port", "9444")],
      files: { "/p/a/WebDriverBiDiServer.json": JSON.stringify({ ws_host: "127.0.0.1", ws_port: 41234 }) },
    });
    expect(discoverEndpoints(d)).toEqual([
      "ws://127.0.0.1:41234/session",
      "ws://127.0.0.1:9444/session",
      "ws://127.0.0.1:9222/session",
    ]);
  });

  it("finds a profile from the files the process has open", () => {
    const d = env({
      processes: () => [ff(100, 1)],
      openFiles: () => ["/home/u/snap/firefox/common/.mozilla/firefox/x.default/places.sqlite"],
      files: { "/home/u/snap/firefox/common/.mozilla/firefox/x.default/WebDriverBiDiServer.json": '{"ws_host":"localhost","ws_port":9222}' },
    });
    expect(discoverEndpoints(d)[0]).toBe("ws://localhost:9222/session");
  });

  it("walks up from a wrapper process to Firefox", () => {
    const d = env({
      ppid: 300,
      processes: () => [{ pid: 300, ppid: 100, argv: ["/bin/sh", "host.sh"] }, ff(100, 1, "--remote-debugging-port", "9555")],
    });
    expect(discoverEndpoints(d)[0]).toBe("ws://127.0.0.1:9555/session");
  });

  it("skips profiles whose prefs turn WebDriver BiDi off", () => {
    const root = "/home/u/.mozilla/firefox";
    const d = env({
      dirs: { [root]: ["a", "b"] },
      files: {
        [`${root}/a/WebDriverBiDiServer.json`]: '{"ws_host":"127.0.0.1","ws_port":1111}',
        [`${root}/a/prefs.js`]: 'user_pref("remote.active-protocols", 2);',
        [`${root}/b/WebDriverBiDiServer.json`]: '{"ws_host":"127.0.0.1","ws_port":2222}',
      },
    });
    expect(discoverEndpoints(d)).toEqual(["ws://127.0.0.1:2222/session", "ws://127.0.0.1:9222/session"]);
  });

  it("knows Firefox main processes from child processes", () => {
    expect(isFirefoxMain(["/snap/firefox/123/usr/lib/firefox/firefox"])).toBe(true);
    expect(isFirefoxMain(["/usr/lib/firefox/firefox", "-contentproc", "-isForBrowser"])).toBe(false);
    expect(isFirefoxMain(["/usr/bin/node", "firefox"])).toBe(false);
    expect(bidiEnabledInPrefs('user_pref("remote.active-protocols", 1);')).toBe(true);
    expect(bidiEnabledInPrefs(undefined)).toBe(true);
  });
});

/** A fake BiDi endpoint: answers commands through `reply`. */
function fakeSocket(reply: (method: string, params: any) => { result?: unknown; error?: string } | "refuse") {
  const sent: Array<{ method: string; params: any; url: string }> = [];
  const sockets: Array<{ url: string; closed: boolean }> = [];
  class FakeWs {
    readyState = 1;
    closed = false;
    private listeners: Record<string, Array<(ev: { data?: unknown }) => void>> = {};
    constructor(readonly url: string) {
      sockets.push(this);
      // "dead" refuses the connection, "hang" never answers, "late" opens after the others.
      if (url.includes("hang")) return;
      if (url.includes("late")) setTimeout(() => this.emit("open", {}), 20);
      else queueMicrotask(() => this.emit(url.includes("dead") ? "error" : "open", {}));
    }
    addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
    emit(type: string, ev: { data?: unknown }) {
      for (const fn of this.listeners[type] ?? []) fn(ev);
    }
    send(data: string) {
      const { id, method, params } = JSON.parse(data);
      sent.push({ method, params, url: this.url });
      const r = reply(method, params);
      if (r === "refuse") return;
      const msg = r.error ? { id, type: "error", error: r.error, message: "nope" } : { id, type: "success", result: r.result ?? {} };
      queueMicrotask(() => this.emit("message", { data: JSON.stringify(msg) }));
    }
    close() {
      this.closed = true;
    }
  }
  return { sent, sockets, WebSocket: FakeWs };
}

describe("TrustedInput (host)", () => {
  const firefoxSession = { result: { capabilities: { browserName: "firefox", browserVersion: "162.0" } } };

  it("tries endpoints and reports the one that works", async () => {
    const { WebSocket } = fakeSocket((m) => (m === "session.new" ? firefoxSession : {}));
    const t = new TrustedInput({ log: () => {}, WebSocket, discover: () => ["ws://dead/session", "ws://ok/session"] });
    expect(await t.connect()).toEqual({ available: true, endpoint: "ws://ok/session", browserVersion: "162.0" });
    await t.close();
  });

  it("tries endpoints in parallel: a hanging one doesn't hold up the working one, and later sessions are ended", async () => {
    const { sent, sockets, WebSocket } = fakeSocket((m) => (m === "session.new" ? firefoxSession : {}));
    const t = new TrustedInput({
      log: () => {},
      WebSocket,
      discover: () => ["ws://hang/session", "ws://dead/session", "ws://ok/session", "ws://late/session"],
    });
    const started = Date.now();
    expect(await t.connect()).toMatchObject({ available: true, endpoint: "ws://ok/session" });
    expect(Date.now() - started).toBeLessThan(1_000); // the hanging endpoint's timeout is 2 s
    await new Promise((r) => setTimeout(r, 60)); // "late" opens and starts a session too
    const byUrl = (part: string) => sockets.find((s) => s.url.includes(part))!;
    // "late" opened a session after "ok" won: that session is ended and closed.
    expect(byUrl("late").closed).toBe(true);
    expect(sent.filter((s) => s.url.includes("late")).map((s) => s.method)).toEqual(["session.new", "session.end"]);
    expect(byUrl("ok").closed).toBe(false);
    await t.close();
  });

  it("names every endpoint it tried when none works", async () => {
    const logs: string[] = [];
    const { sockets, WebSocket } = fakeSocket((m) => (m === "session.new" ? { result: { capabilities: { browserName: "chrome" } } } : {}));
    const t = new TrustedInput({ log: (...a) => logs.push(a.join(" ")), WebSocket, discover: () => ["ws://dead/session", "ws://other/session"] });
    const r = await t.connect();
    expect(r.available).toBe(false);
    expect(r.reason).toMatch(/ws:\/\/dead\/session: can't connect.*; ws:\/\/other\/session: not Firefox \(chrome\)/);
    expect(sockets.find((s) => s.url.includes("other"))?.closed).toBe(true);
    expect(logs.at(-1)).toMatch(/trusted input unavailable \(checked in \d+ ms\)/);
  });

  it("is unavailable with a reason when the session is refused, and remembers that for a moment", async () => {
    let tries = 0;
    const { WebSocket } = fakeSocket(() => (tries++, { error: "session not created" }));
    const t = new TrustedInput({ log: () => {}, WebSocket, discover: () => ["ws://a/session"] });
    const r = await t.connect();
    expect(r.available).toBe(false);
    expect(r.reason).toMatch(/session not created/);
    await t.connect();
    expect(tries).toBe(1);
  });

  it("finds the tab's context by its marker", async () => {
    const { WebSocket } = fakeSocket((m, p) => {
      if (m === "session.new") return firefoxSession;
      if (m === "browsingContext.getTree") return { result: { contexts: [{ context: "c1" }, { context: "c2" }] } };
      if (m === "script.evaluate") return { result: { result: { value: p.target.context === "c2" ? "marker-123" : null } } };
      return {};
    });
    const t = new TrustedInput({ log: () => {}, WebSocket, discover: () => ["ws://a/session"] });
    expect(await t.locate({ marker: "marker-123" })).toEqual({ context: "c2" });
    await expect(t.locate({ marker: "marker-999" })).rejects.toMatchObject({ code: ErrorCodes.BidiUnavailable });
    await t.close();
  });

  it("releases input after actions, and tells 'nothing sent' from 'may have run'", async () => {
    let fail: string | undefined;
    const { sent, WebSocket } = fakeSocket((m) => {
      if (m === "session.new") return firefoxSession;
      if (m === "input.performActions" && fail) return { error: fail };
      return {};
    });
    const t = new TrustedInput({ log: () => {}, WebSocket, discover: () => ["ws://a/session"] });
    await t.perform({ context: "c", actions: [] });
    expect(sent.map((s) => s.method)).toEqual(["session.new", "input.performActions", "input.releaseActions"]);
    fail = "no such frame";
    await expect(t.perform({ context: "c", actions: [] })).rejects.toMatchObject({ code: ErrorCodes.BidiUnavailable });
    fail = "unknown error";
    const err = await t.perform({ context: "c", actions: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(MethodError);
    expect(err.code).toBe(ErrorCodes.BidiFailed);
    await t.close();
    expect(sent.at(-1)?.method).toBe("session.end");
  });

  it("is unavailable when turned off", async () => {
    const t = new TrustedInput({ log: () => {}, WebSocket: fakeSocket(() => ({})).WebSocket, discover: () => [] });
    expect(await t.connect()).toMatchObject({ available: false, reason: expect.stringMatching(/turned off/) });
    await expect(t.handle("bidi.perform", { context: "c", actions: [] })).rejects.toMatchObject({ code: ErrorCodes.BidiUnavailable });
  });
});
