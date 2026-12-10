// Minimal DevTools protocol client for test assertions: connects to the test
// browser's --remote-debugging-port and evaluates expressions in a page.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "./harness.js";

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

export class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly sessions = new Map<string, string>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else p.resolve(msg.result);
    });
  }

  /** Connect to the browser of a profile launched with --remote-debugging-port=0. */
  static async connect(profileDir: string): Promise<CdpClient> {
    const portFile = join(profileDir, "DevToolsActivePort");
    let lines: string[] = [];
    await waitFor(
      () => {
        try {
          lines = readFileSync(portFile, "utf8").trim().split("\n");
          return lines.length >= 2;
        } catch {
          return false;
        }
      },
      20_000,
      "DevToolsActivePort",
    );
    const ws = new WebSocket(`ws://127.0.0.1:${lines[0]}${lines[1]}`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP websocket failed")), { once: true });
    });
    return new CdpClient(ws);
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** A flattened session on the page target at `url` (attached on first use). */
  async sessionFor(url: string): Promise<string> {
    const known = this.sessions.get(url);
    if (known) return known;
    const { targetInfos } = await this.send<{ targetInfos: Array<{ targetId: string; type: string; url: string }> }>(
      "Target.getTargets",
    );
    const target = targetInfos.find((t) => t.type === "page" && t.url === url);
    if (!target) throw new Error(`no page target at ${url}: ${JSON.stringify(targetInfos)}`);
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    this.sessions.set(url, sessionId);
    return sessionId;
  }

  /** Runtime.evaluate in the page at `url`; returns the value. */
  async evaluate<T = any>(url: string, expression: string): Promise<T> {
    const sessionId = await this.sessionFor(url);
    const { result, exceptionDetails } = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(exceptionDetails)}`);
    return result.value as T;
  }

  close(): void {
    this.ws.close();
  }

  /** The Hermes extension's base URL ("chrome-extension://<id>/"), from its service worker target. */
  async extensionBase(): Promise<string> {
    for (let i = 0; ; i++) {
      const { targetInfos } = await this.send<{ targetInfos: Array<{ type: string; url: string }> }>("Target.getTargets");
      const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.endsWith("/service-worker.js"));
      if (worker) return new URL("./", worker.url).href;
      if (i > 50) throw new Error(`no extension service worker: ${JSON.stringify(targetInfos)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /**
   * Run an expression in a throwaway extension page (the popup), which has
   * chrome.storage access, then close it.
   */
  async inExtension<T = any>(expression: string): Promise<T> {
    const url = `${await this.extensionBase()}popup.html#harness`;
    const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", { url, background: true });
    try {
      // The target reports its URL before the extension document commits, so
      // an early evaluate can land in the initial blank document, where
      // chrome.storage is undefined. Wait for the extension context first.
      const ready = `location.href === ${JSON.stringify(url)} && typeof chrome !== "undefined" && !!chrome.storage`;
      for (let i = 0; ; i++) {
        try {
          if (await this.evaluate<boolean>(url, ready)) break;
          if (i > 100) throw new Error(`extension page never became ready: ${url}`);
        } catch (err) {
          if (i > 100 || !/no page target/.test(String(err))) throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return await this.evaluate<T>(url, expression);
    } finally {
      this.sessions.delete(url);
      await this.send("Target.closeTarget", { targetId });
    }
  }

  /** Mark origins as "Always allow" so tests that aren't about approval don't get prompted. */
  async approveSites(origins: string[]): Promise<void> {
    const sites = Object.fromEntries(origins.map((o) => [o, "always"]));
    await this.inExtension(
      `chrome.storage.local.get("approvedSites").then((r) => chrome.storage.local.set({ approvedSites: { ...r.approvedSites, ...${JSON.stringify(sites)} } }))`,
    );
  }
}
