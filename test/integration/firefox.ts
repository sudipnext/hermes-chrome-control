// Firefox for the integration tests: a downloaded Firefox (never the user's),
// a throwaway profile and HOME, the unsigned build installed as a temporary
// add-on over WebDriver BiDi (webExtension.install), and the native host
// registered in that throwaway HOME's ~/.mozilla/native-messaging-hosts.
// Firefox finds host manifests under $HOME, so the real ~/.mozilla is never
// read or written.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot, runInstall, sleep, socketRequest, waitFor } from "./harness.js";

export const firefoxExtensionDir = join(repoRoot, "extension/dist/firefox");

/** FIREFOX_PATH, else the newest Firefox `npx @puppeteer/browsers install firefox@stable` put in ~/.hermes/tools/firefox. */
function findFirefox(): string {
  if (process.env.FIREFOX_PATH) return process.env.FIREFOX_PATH;
  const root = join(homedir(), ".hermes/tools/firefox/firefox");
  if (!existsSync(root)) return "";
  const builds = readdirSync(root).filter((d) => d.startsWith("linux-")).sort().reverse();
  for (const build of builds) {
    const bin = join(root, build, "firefox/firefox");
    if (existsSync(bin)) return bin;
  }
  return "";
}

export const firefoxPath = findFirefox();
export const firefoxAvailable = firefoxPath !== "" && existsSync(firefoxPath) && process.platform === "linux";

const PREFS: Record<string, string | number | boolean> = {
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "browser.aboutwelcome.enabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  "app.update.disabledForTesting": true,
  // MV3 host permissions are opt-in in Firefox; the test add-on gets them up front.
  "extensions.originControls.grantByDefault": true,
  "extensions.autoDisableScopes": 0,
};

type BidiResult = Record<string, unknown>;

/** A minimal WebDriver BiDi client (Node's global WebSocket). */
export class Bidi {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: BidiResult) => void; reject: (e: Error) => void }>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; type: string; result?: BidiResult; error?: string; message?: string };
      if (msg.id === undefined) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.type === "error") waiter.reject(new Error(`${msg.error}: ${msg.message}`));
      else waiter.resolve(msg.result ?? {});
    });
  }

  static async connect(url: string): Promise<Bidi> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`can't connect to ${url}`)), { once: true });
    });
    return new Bidi(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<BidiResult> {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  close(): void {
    this.ws.close();
  }

  /** Top-level browsing contexts (tabs): id and url. */
  async tabs(): Promise<Array<{ context: string; url: string }>> {
    const { contexts } = (await this.send("browsingContext.getTree", { maxDepth: 0 })) as {
      contexts: Array<{ context: string; url: string }>;
    };
    return contexts;
  }

  async contextFor(url: string): Promise<string> {
    const hit = (await this.tabs()).find((c) => c.url === url);
    if (!hit) throw new Error(`no tab at ${url}: ${JSON.stringify(await this.tabs())}`);
    return hit.context;
  }

  /** Evaluate in the page (main world); returns the deserialized primitive/JSON. */
  async evaluate(url: string, expression: string): Promise<unknown> {
    const context = await this.contextFor(url);
    const r = (await this.send("script.evaluate", {
      expression: `JSON.stringify(${expression})`,
      target: { context },
      awaitPromise: true,
    })) as { type: string; result?: { value?: string }; exceptionDetails?: { text: string } };
    if (r.type === "exception") throw new Error(r.exceptionDetails?.text ?? "exception");
    return r.result?.value === undefined ? undefined : JSON.parse(r.result.value);
  }

  /**
   * Centre of a button in the Hermes control bar (closed shadow root), in
   * CSS pixels, or undefined if it isn't shown.
   */
  async barButton(url: string, cls: string): Promise<{ x: number; y: number } | undefined> {
    const context = await this.contextFor(url);
    const hosts = (await this.send("browsingContext.locateNodes", {
      context,
      locator: { type: "css", value: "body > *, html > *" },
      serializationOptions: { includeShadowTree: "all" },
    })) as { nodes: Array<{ sharedId: string; value?: { shadowRoot?: { sharedId: string } | null } }> };
    for (const host of hosts.nodes) {
      const root = host.value?.shadowRoot;
      if (!root) continue;
      const found = (await this.send("browsingContext.locateNodes", {
        context,
        locator: { type: "css", value: `button.${cls}` },
        startNodes: [{ sharedId: root.sharedId }],
      })) as { nodes: Array<{ sharedId: string }> };
      const button = found.nodes[0];
      if (!button) continue;
      const r = (await this.send("script.callFunction", {
        functionDeclaration:
          "(el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);" +
          " return JSON.stringify(r.width > 0 && s.display !== 'none' && s.visibility !== 'hidden' ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null); }",
        arguments: [{ sharedId: button.sharedId }],
        target: { context },
        awaitPromise: false,
      })) as { result?: { value?: string } };
      const at = JSON.parse(r.result?.value ?? "null") as { x: number; y: number } | null;
      if (at) return at;
    }
    return undefined;
  }

  /** A trusted click (isTrusted events) at CSS pixel coordinates of the tab at `url`. */
  async click(url: string, at: { x: number; y: number }): Promise<void> {
    const context = await this.contextFor(url);
    await this.send("input.performActions", {
      context,
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", x: Math.round(at.x), y: Math.round(at.y) },
            { type: "pointerDown", button: 0 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }
}

export class TestFirefox {
  readonly profileDir: string;
  /** Firefox's HOME: native host manifests go in its .mozilla. */
  readonly homeDir: string;
  readonly socketPath: string;
  readonly logPath: string;
  process: ChildProcess | undefined;
  bidi: Bidi | undefined;
  output = "";

  constructor(name: string, opts: { socketPath?: string } = {}) {
    const profilesRoot = join(repoRoot, ".test-profiles");
    mkdirSync(profilesRoot, { recursive: true });
    const base = mkdtempSync(join(profilesRoot, `ff-${name}-`));
    this.profileDir = join(base, "profile");
    this.homeDir = join(base, "home");
    mkdirSync(this.profileDir);
    mkdirSync(this.homeDir);
    const runtimeDir = process.env.XDG_RUNTIME_DIR ?? tmpdir();
    this.socketPath = opts.socketPath ?? join(runtimeDir, `hcc-ff-${name}-${process.pid}.sock`);
    this.logPath = join(base, "native-host.log");
  }

  get hostsDir(): string {
    return join(this.homeDir, ".mozilla", "native-messaging-hosts");
  }

  /** Register the native host in the throwaway HOME, through the dev installer. */
  install() {
    return runInstall(["--no-build", "--user-data-dir", join(this.profileDir, "chrome-unused"), "--firefox-hosts-dir", this.hostsDir]);
  }

  /** Start Firefox headless with BiDi, then install the add-on temporarily. */
  async launch(
    opts: { env?: NodeJS.ProcessEnv; defaultSocket?: boolean; extensionDir?: string; prefs?: Record<string, string | number | boolean>; args?: string[] } = {},
  ): Promise<void> {
    writeFileSync(
      join(this.profileDir, "user.js"),
      Object.entries({ ...PREFS, ...opts.prefs })
        .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
        .join("\n") + "\n",
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      HOME: this.homeDir,
      MOZ_HEADLESS: "1",
      HERMES_CHROME_CONTROL_SOCKET_FIREFOX: this.socketPath,
      HERMES_CHROME_CONTROL_LOG: this.logPath,
    };
    delete env.HERMES_CHROME_CONTROL_SOCKET;
    if (opts.defaultSocket) delete env.HERMES_CHROME_CONTROL_SOCKET_FIREFOX;
    this.process = spawn(
      firefoxPath,
      ["--headless", "--no-remote", "--profile", this.profileDir, "--remote-debugging-port", "0", "--window-size", "1280,800", ...(opts.args ?? []), "about:blank"],
      { env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    this.process.stdout?.on("data", (d) => (this.output += d));
    this.process.stderr?.on("data", (d) => (this.output += d));
    let url = "";
    await waitFor(
      () => {
        url = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(this.output)?.[1] ?? "";
        return url !== "";
      },
      30_000,
      `Firefox's BiDi endpoint\n${this.output}`,
    );
    this.bidi = await Bidi.connect(`${url}/session`);
    await this.bidi.send("session.new", { capabilities: {} });
    await this.bidi.send("webExtension.install", { extensionData: { type: "path", path: opts.extensionDir ?? firefoxExtensionDir } });
  }

  /**
   * End the test's BiDi session (Firefox allows one), so the native host can
   * open its own for trusted input. Page checks then go through the js tool.
   */
  async releaseBidi(): Promise<void> {
    const bidi = this.bidi;
    this.bidi = undefined;
    if (!bidi) return;
    await bidi.send("session.end").catch(() => {});
    bidi.close();
  }

  async waitForReady(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    try {
      await waitFor(() => existsSync(this.socketPath), timeoutMs, `the Firefox native host socket\n${this.output}`);
    } catch (err) {
      const log = existsSync(this.logPath) ? readFileSync(this.logPath, "utf8") : "(no host log)";
      throw new Error(`${(err as Error).message}\nhost log:\n${log}`);
    }
    for (let i = 0; ; i++) {
      const reply = (await socketRequest(this.socketPath, { id: `ready-${i}`, method: "ping" }).catch((e) => e)) as {
        result?: { pong?: boolean };
      };
      if (reply?.result?.pong) return;
      if (Date.now() > deadline) throw new Error(`the Firefox extension never answered ping: ${String(reply)}`);
      await sleep(100);
    }
  }

  async stop(): Promise<void> {
    this.bidi?.close();
    const proc = this.process;
    if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = new Promise((r) => proc.once("exit", () => r(true)));
    process.kill(-proc.pid, "SIGTERM");
    if (await Promise.race([exited, sleep(5000).then(() => false)])) return;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }

  async dispose(): Promise<void> {
    await this.stop();
    rmSync(join(this.profileDir, ".."), { recursive: true, force: true });
  }
}
