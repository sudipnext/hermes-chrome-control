// Trusted input for Firefox over WebDriver BiDi.
//
// Firefox has no chrome.debugger, so its extension can only dispatch
// synthetic DOM events. When Firefox runs with --remote-debugging-port, its
// WebDriver BiDi endpoint can send input.performActions, which pages see as
// real (isTrusted) input. The host finds that endpoint, holds one BiDi
// session (Firefox allows only one), and runs the actions the extension asks
// for. All approval, blocklist and sensitive-field checks happen in the
// extension before it asks.
//
// Endpoint discovery, first match wins:
//   1. HERMES_CHROME_CONTROL_BIDI: "off", a port, or a ws:// URL (only that).
//   2. The Firefox that started this host (parent process): its
//      --remote-debugging-port, or WebDriverBiDiServer.json in its profile
//      (Firefox writes the actual port there, also for port 0).
//   3. Other running Firefox processes, and WebDriverBiDiServer.json in the
//      usual profile folders (deb/tarball, snap, flatpak, macOS).
//   4. 127.0.0.1:9222, Firefox's default port.
// A profile whose prefs.js turns BiDi off (remote.active-protocols without
// bit 1) is skipped. Which tab belongs to which context is settled by the
// extension's marker (bidi.locate), so a BiDi endpoint of some other Firefox
// never receives actions meant for this one.
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  BIDI_MARKER_ATTRIBUTE,
  ErrorCodes,
  MethodError,
  type BidiConnectResult,
  type BidiLocateParams,
  type BidiLocateResult,
  type BidiPerformParams,
} from "@hermes-chrome-control/shared";
import type { Logger } from "./log.js";

export const DEFAULT_BIDI_PORT = 9222;
/** End the session after this long without actions, so other WebDriver clients can have it. */
export const BIDI_IDLE_MS = 60_000;
const CONNECT_TIMEOUT_MS = 2_000;
const COMMAND_TIMEOUT_MS = 20_000;
/** An endpoint that didn't work isn't tried again for this long. */
const RETRY_AFTER_MS = 5_000;

// --- Discovery ----------------------------------------------------------------------

export interface ProcessInfo {
  pid: number;
  ppid: number;
  argv: string[];
}

/** What discovery reads from the system; tests pass fakes. */
export interface DiscoveryEnv {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  ppid: number;
  readFile(path: string): string | undefined;
  listDir(path: string): string[];
  /** Processes by pid (Linux /proc); empty where there is no /proc. */
  processes(): ProcessInfo[];
  /** Files a process has open (Linux /proc/<pid>/fd). */
  openFiles(pid: number): string[];
}

export function systemDiscoveryEnv(): DiscoveryEnv {
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  const list = (path: string) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  };
  return {
    env: process.env,
    home: homedir(),
    platform: process.platform,
    ppid: process.ppid,
    readFile: read,
    listDir: list,
    processes: () => {
      if (!existsSync("/proc/self")) return [];
      const out: ProcessInfo[] = [];
      for (const name of list("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const cmdline = read(`/proc/${name}/cmdline`);
        const stat = read(`/proc/${name}/stat`);
        if (!cmdline || !stat) continue;
        // pid (comm) state ppid ...; comm may hold spaces and parentheses.
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        out.push({ pid: Number(name), ppid, argv: cmdline.split("\0").filter(Boolean) });
      }
      return out;
    },
    openFiles: (pid) => {
      const dir = `/proc/${pid}/fd`;
      const files: string[] = [];
      for (const fd of list(dir)) {
        try {
          files.push(readlinkSync(join(dir, fd)));
        } catch {
          // Closed meanwhile, or not ours to read.
        }
      }
      return files;
    },
  };
}

/** A Firefox main process (not a content/GPU/utility child). */
export function isFirefoxMain(argv: readonly string[]): boolean {
  const exe = basename(argv[0] ?? "");
  if (exe !== "firefox" && exe !== "firefox-bin" && exe !== "firefox-esr") return false;
  return !argv.includes("-contentproc") && !argv.some((a) => a === "-isForBrowser" || a.startsWith("-parentBuildID"));
}

/** A command-line option's value: `--name value`, `-name value` or `--name=value`. */
function option(argv: readonly string[], name: string): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === `--${name}` || a === `-${name}`) return argv[i + 1];
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}

/** The profile folder of a running Firefox: --profile, else the folder of an open places.sqlite. */
export function profileOf(p: ProcessInfo, d: DiscoveryEnv): string | undefined {
  const flag = option(p.argv, "profile");
  if (flag) return flag;
  const places = d.openFiles(p.pid).find((f) => f.endsWith("/places.sqlite") || f.endsWith("/cookies.sqlite"));
  return places ? dirname(places) : undefined;
}

/** False when prefs.js sets remote.active-protocols without WebDriver BiDi (bit 1). */
export function bidiEnabledInPrefs(prefs: string | undefined): boolean {
  const m = /user_pref\("remote\.active-protocols",\s*(\d+)\)/.exec(prefs ?? "");
  return !m || (Number(m[1]) & 1) === 1;
}

/** The endpoint a profile's WebDriverBiDiServer.json names, unless its prefs turn BiDi off. */
export function endpointFromProfile(profile: string, d: DiscoveryEnv): string | undefined {
  if (!bidiEnabledInPrefs(d.readFile(join(profile, "prefs.js")))) return undefined;
  const raw = d.readFile(join(profile, "WebDriverBiDiServer.json"));
  if (!raw) return undefined;
  try {
    const { ws_host: host, ws_port: port } = JSON.parse(raw) as { ws_host?: unknown; ws_port?: unknown };
    if (typeof port !== "number" || port <= 0) return undefined;
    return sessionUrl(typeof host === "string" && host ? host : "127.0.0.1", port);
  } catch {
    return undefined;
  }
}

const sessionUrl = (host: string, port: number) => `ws://${host.includes(":") ? `[${host}]` : host}:${port}/session`;

function endpointsOf(p: ProcessInfo, d: DiscoveryEnv): string[] {
  const out: string[] = [];
  const profile = profileOf(p, d);
  // The JSON has the real port (also when the flag said 0).
  const fromProfile = profile ? endpointFromProfile(profile, d) : undefined;
  if (fromProfile) out.push(fromProfile);
  const port = Number(option(p.argv, "remote-debugging-port"));
  if (Number.isInteger(port) && port > 0 && !(profile && !bidiEnabledInPrefs(d.readFile(join(profile, "prefs.js"))))) {
    out.push(sessionUrl("127.0.0.1", port));
  }
  return out;
}

/** Folders holding Firefox profiles, for WebDriverBiDiServer.json. */
function profileRoots(d: DiscoveryEnv): string[] {
  const h = d.home;
  if (d.platform === "darwin") return [join(h, "Library/Application Support/Firefox/Profiles")];
  return [
    join(h, ".mozilla/firefox"),
    join(h, "snap/firefox/common/.mozilla/firefox"),
    join(h, ".var/app/org.mozilla.firefox/.mozilla/firefox"),
    join(h, ".config/mozilla/firefox"),
  ];
}

/** Candidate BiDi session URLs, most likely first, or [] when turned off. */
export function discoverEndpoints(d: DiscoveryEnv): string[] {
  const override = d.env.HERMES_CHROME_CONTROL_BIDI?.trim();
  if (override) {
    if (/^(off|0|false|no|synthetic)$/i.test(override)) return [];
    if (/^\d+$/.test(override)) return [sessionUrl("127.0.0.1", Number(override))];
    if (/^wss?:\/\//.test(override)) return [/\/session$/.test(override) ? override : `${override.replace(/\/$/, "")}/session`];
  }
  const out: string[] = [];
  const add = (urls: string[]) => {
    for (const u of urls) if (!out.includes(u)) out.push(u);
  };
  const procs = d.processes();
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  // The Firefox that started us (directly, or a few levels up).
  let parent = byPid.get(d.ppid);
  for (let depth = 0; parent && depth < 4; depth++) {
    if (isFirefoxMain(parent.argv)) {
      add(endpointsOf(parent, d));
      break;
    }
    parent = byPid.get(parent.ppid);
  }
  for (const p of procs) if (isFirefoxMain(p.argv)) add(endpointsOf(p, d));
  for (const root of profileRoots(d)) {
    for (const name of d.listDir(root)) {
      const url = endpointFromProfile(join(root, name), d);
      if (url) add([url]);
    }
  }
  add([sessionUrl("127.0.0.1", DEFAULT_BIDI_PORT)]);
  return out;
}

// --- The BiDi client ----------------------------------------------------------------

interface BidiMessage {
  id?: number;
  type?: string;
  result?: Record<string, unknown>;
  error?: string;
  message?: string;
}

/** A BiDi command answered with an error. */
export class BidiCommandError extends Error {
  constructor(
    readonly error: string,
    message: string,
  ) {
    super(`${error}: ${message}`);
    this.name = "BidiCommandError";
  }
}

interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { data?: unknown }) => void, opts?: { once?: boolean }): void;
}

type WebSocketCtor = new (url: string) => WebSocketLike;

export class BidiConnection {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  closed = false;

  private constructor(private readonly ws: WebSocketLike) {
    ws.addEventListener("message", (ev) => {
      let msg: BidiMessage;
      try {
        msg = JSON.parse(String(ev.data)) as BidiMessage;
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.type === "error") waiter.reject(new BidiCommandError(msg.error ?? "error", msg.message ?? ""));
      else waiter.resolve(msg.result ?? {});
    });
    ws.addEventListener("close", () => this.fail(new Error("the WebDriver BiDi connection closed")));
    ws.addEventListener("error", () => this.fail(new Error("the WebDriver BiDi connection failed")));
  }

  private fail(err: Error): void {
    this.closed = true;
    for (const [, w] of this.pending) w.reject(err);
    this.pending.clear();
  }

  static async open(url: string, Ctor: WebSocketCtor, timeoutMs = CONNECT_TIMEOUT_MS): Promise<BidiConnection> {
    const ws = new Ctor(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`no answer from ${url}`));
      }, timeoutMs);
      ws.addEventListener("open", () => (clearTimeout(timer), resolve()), { once: true });
      ws.addEventListener("error", () => (clearTimeout(timer), reject(new Error(`can't connect to ${url}`))), { once: true });
    });
    return new BidiConnection(ws);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("the WebDriver BiDi connection is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

/** Connect to one endpoint and start a Firefox session there; closes the socket if that fails. */
async function openSession(url: string, Ctor: WebSocketCtor): Promise<{ conn: BidiConnection; browserVersion: string }> {
  const conn = await BidiConnection.open(url, Ctor);
  try {
    const { capabilities } = (await conn.send(
      "session.new",
      // Never answer the user's own alert/confirm/prompt dialogs.
      { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: "ignore" } } } },
      CONNECT_TIMEOUT_MS * 2,
    )) as { capabilities?: { browserName?: string; browserVersion?: string } };
    if (capabilities?.browserName !== "firefox") throw new Error(`not Firefox (${capabilities?.browserName ?? "unknown"})`);
    return { conn, browserVersion: capabilities.browserVersion ?? "" };
  } catch (err) {
    conn.close();
    throw err;
  }
}

/** End a session we won't use, so that Firefox can give one to someone else. */
async function endSession(conn: BidiConnection): Promise<void> {
  await conn.send("session.end", {}, 1_000).catch(() => {});
  conn.close();
}

export interface TrustedInputOptions {
  log: Logger;
  discover?: () => string[];
  WebSocket?: WebSocketCtor;
  idleMs?: number;
  now?: () => number;
}

/**
 * The host's side of trusted input: one BiDi session, opened on demand and
 * closed when idle.
 */
export class TrustedInput {
  private conn: BidiConnection | null = null;
  private endpoint = "";
  private browserVersion = "";
  private connecting: Promise<BidiConnectResult> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastFailure: { at: number; reason: string } | null = null;
  private readonly discover: () => string[];
  private readonly Ctor: WebSocketCtor | undefined;
  private readonly idleMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: TrustedInputOptions) {
    this.discover = opts.discover ?? (() => discoverEndpoints(systemDiscoveryEnv()));
    this.Ctor = opts.WebSocket ?? (globalThis as unknown as { WebSocket?: WebSocketCtor }).WebSocket;
    this.idleMs = opts.idleMs ?? BIDI_IDLE_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Requests from the extension. Throws MethodError (bidi_unavailable / bidi_failed). */
  async handle(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "bidi.connect":
        return this.connect();
      case "bidi.locate":
        return this.locate(params as BidiLocateParams);
      case "bidi.perform":
        return this.perform(params as BidiPerformParams);
      default:
        throw new MethodError(ErrorCodes.MethodNotFound, `unknown host method: ${method}`);
    }
  }

  connect(): Promise<BidiConnectResult> {
    if (this.conn && !this.conn.closed) {
      this.touch();
      return Promise.resolve({ available: true, endpoint: this.endpoint, browserVersion: this.browserVersion });
    }
    if (this.lastFailure && this.now() - this.lastFailure.at < RETRY_AFTER_MS) {
      return Promise.resolve({ available: false, reason: this.lastFailure.reason });
    }
    this.connecting ??= this.open().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async open(): Promise<BidiConnectResult> {
    const Ctor = this.Ctor;
    if (!Ctor) return this.unavailable("this Node.js has no WebSocket (needs Node 22 or newer)");
    const started = this.now();
    const urls = this.discover();
    if (urls.length === 0) return this.unavailable("turned off (HERMES_CHROME_CONTROL_BIDI)");
    // Every endpoint at once, so a dead or slow one doesn't hold up the rest:
    // the first Firefox session wins, and any that open later are ended.
    let won = false;
    const attempts = urls.map(async (url) => {
      const opened = await openSession(url, Ctor);
      if (won) {
        void endSession(opened.conn);
        throw new Error("another endpoint answered first");
      }
      won = true;
      return { url, ...opened };
    });
    let winner: { url: string; conn: BidiConnection; browserVersion: string };
    try {
      winner = await Promise.any(attempts);
    } catch (err) {
      const errors = err instanceof AggregateError ? err.errors : [err];
      const tried = urls.map((url, i) => `${url}: ${errors[i] instanceof Error ? errors[i].message : String(errors[i])}`);
      return this.unavailable(
        `no usable WebDriver BiDi endpoint (start Firefox with --remote-debugging-port): ${tried.join("; ")}`,
        this.now() - started,
      );
    }
    this.conn = winner.conn;
    this.endpoint = winner.url;
    this.browserVersion = winner.browserVersion;
    this.lastFailure = null;
    this.opts.log(`trusted input: WebDriver BiDi session on ${winner.url} (Firefox ${this.browserVersion})`);
    this.touch();
    return { available: true, endpoint: winner.url, browserVersion: this.browserVersion };
  }

  private unavailable(reason: string, tookMs?: number): BidiConnectResult {
    this.lastFailure = { at: this.now(), reason };
    this.opts.log(`trusted input unavailable${tookMs === undefined ? "" : ` (checked in ${tookMs} ms)`}:`, reason);
    return { available: false, reason };
  }

  private touch(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.close("idle"), this.idleMs);
    this.idleTimer.unref?.();
  }

  private async session(): Promise<BidiConnection> {
    const r = await this.connect();
    if (!r.available || !this.conn) throw new MethodError(ErrorCodes.BidiUnavailable, r.reason ?? "WebDriver BiDi is not available");
    return this.conn;
  }

  async locate(params: BidiLocateParams): Promise<BidiLocateResult> {
    const marker = params?.marker;
    if (typeof marker !== "string" || marker.length < 8) throw new MethodError(ErrorCodes.InvalidParams, "marker must be a string");
    const conn = await this.session();
    try {
      const { contexts } = (await conn.send("browsingContext.getTree", { maxDepth: 0 })) as { contexts?: Array<{ context: string }> };
      for (const { context } of contexts ?? []) {
        const r = (await conn
          .send("script.evaluate", {
            // A sandbox: the page's own scripts can't interfere with the read.
            expression: `document.documentElement?.getAttribute(${JSON.stringify(BIDI_MARKER_ATTRIBUTE)})`,
            target: { context, sandbox: "hermes" },
            awaitPromise: false,
          })
          .catch(() => undefined)) as { result?: { value?: unknown } } | undefined;
        if (r?.result?.value === marker) return { context };
      }
    } catch (err) {
      throw new MethodError(ErrorCodes.BidiUnavailable, `could not list Firefox tabs over WebDriver BiDi: ${(err as Error).message}`);
    }
    throw new MethodError(
      ErrorCodes.BidiUnavailable,
      `the tab isn't in the Firefox at ${this.endpoint} (a different Firefox has remote debugging on)`,
    );
  }

  async perform(params: BidiPerformParams): Promise<Record<string, never>> {
    if (typeof params?.context !== "string" || !Array.isArray(params.actions)) {
      throw new MethodError(ErrorCodes.InvalidParams, "expected {context, actions}");
    }
    const conn = await this.session();
    this.touch();
    try {
      await conn.send("input.performActions", { context: params.context, actions: params.actions });
    } catch (err) {
      // Errors Firefox reports before it dispatches anything: safe to fall back.
      if (err instanceof BidiCommandError && (err.error === "no such frame" || err.error === "invalid argument")) {
        throw new MethodError(ErrorCodes.BidiUnavailable, `WebDriver BiDi refused the action: ${err.message}`);
      }
      throw new MethodError(ErrorCodes.BidiFailed, `trusted input failed partway: ${(err as Error).message}`);
    } finally {
      // Release held keys and buttons whatever happened.
      await conn.send("input.releaseActions", { context: params.context }).catch(() => {});
    }
    return {};
  }

  async close(reason = "closed"): Promise<void> {
    clearTimeout(this.idleTimer);
    const conn = this.conn;
    this.conn = null;
    if (!conn || conn.closed) return;
    this.opts.log(`trusted input: ending the WebDriver BiDi session (${reason})`);
    await conn.send("session.end", {}, 1_000).catch(() => {});
    conn.close();
  }
}
