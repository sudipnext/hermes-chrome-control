// `hermes-chrome-control doctor`: checks each link of the chain an install
// sets up (node, host manifests, socket, extension, Hermes MCP entry) and
// prints what to do about the broken ones.
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_ID, NATIVE_HOST_NAME } from "@hermes-chrome-control/shared";
import { BridgeError, SocketBridge, type Connector } from "./bridge.js";

/** The name install.sh registers the MCP server under in Hermes. */
export const HERMES_SERVER_NAME = "chrome-control";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do about a warn or fail. */
  fix?: string;
}

export interface Browser {
  name: string;
  /** The browser's user data directory; host manifests go in its NativeMessagingHosts/. */
  dir: string;
}

/** Keep in sync with the browser list in install.sh and uninstall.sh. */
export function browserDirs(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): Browser[] {
  if (platform === "darwin") {
    const base = join(home, "Library", "Application Support");
    return [
      { name: "Google Chrome", dir: join(base, "Google", "Chrome") },
      { name: "Chromium", dir: join(base, "Chromium") },
      { name: "Brave", dir: join(base, "BraveSoftware", "Brave-Browser") },
      { name: "Microsoft Edge", dir: join(base, "Microsoft Edge") },
    ];
  }
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  return [
    { name: "Google Chrome", dir: join(config, "google-chrome") },
    { name: "Chromium", dir: join(config, "chromium") },
    { name: "Brave", dir: join(config, "BraveSoftware", "Brave-Browser") },
    { name: "Microsoft Edge", dir: join(config, "microsoft-edge") },
  ];
}

export interface DoctorOptions {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** `process.version`, e.g. "v22.1.0". */
  nodeVersion: string;
  nodePath: string;
  /** Path of the MCP server entry Hermes should start (this file's bundle). */
  mcpEntry: string;
  socketPath: string;
  /** Opens the socket; tests pass a fake. */
  connect?: Connector;
  pingTimeoutMs?: number;
}

const REINSTALL = "re-run the installer: curl -fsSL https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/install.sh | bash";

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function checkNode(opts: DoctorOptions): Check {
  const major = Number(/^v?(\d+)/.exec(opts.nodeVersion)?.[1] ?? 0);
  if (major >= 20) return { name: "node", status: "ok", detail: `${opts.nodeVersion} (${opts.nodePath})` };
  return {
    name: "node",
    status: "fail",
    detail: `${opts.nodeVersion} is too old (${opts.nodePath})`,
    fix: "install Node 20 or newer, then re-run the installer so the launcher pins it",
  };
}

/** One check per browser whose user data directory exists. */
export function checkHostManifests(opts: DoctorOptions): Check[] {
  const browsers = browserDirs(opts.platform, opts.home, opts.env).filter((b) => existsSync(b.dir));
  if (browsers.length === 0) {
    return [
      {
        name: "browsers",
        status: "fail",
        detail: "no Google Chrome, Chromium, Brave or Microsoft Edge profile found",
        fix: "start your browser once, then re-run the installer",
      },
    ];
  }
  return browsers.map((browser): Check => {
    const name = `host manifest (${browser.name})`;
    const file = join(browser.dir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`);
    if (!existsSync(file)) return { name, status: "fail", detail: `missing ${file}`, fix: REINSTALL };
    let manifest: { path?: unknown; allowed_origins?: unknown };
    try {
      manifest = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      return { name, status: "fail", detail: `${file} is not valid JSON: ${(err as Error).message}`, fix: REINSTALL };
    }
    const origin = `chrome-extension://${EXTENSION_ID}/`;
    if (!Array.isArray(manifest.allowed_origins) || !manifest.allowed_origins.includes(origin)) {
      return { name, status: "fail", detail: `${file} does not allow ${origin}`, fix: REINSTALL };
    }
    const launcher = typeof manifest.path === "string" ? manifest.path : "";
    if (!launcher || !isExecutable(launcher)) {
      return { name, status: "fail", detail: `launcher ${launcher || "(none)"} is missing or not executable`, fix: REINSTALL };
    }
    // The launcher pins node and the host script: `exec "<node>" "<host.js>"`.
    const pinned = /exec "([^"]+)" "([^"]+)"/.exec(readFileSync(launcher, "utf8"));
    if (pinned) {
      const [, node, host] = pinned as unknown as [string, string, string];
      if (!isExecutable(node)) {
        return { name, status: "fail", detail: `launcher pins ${node}, which no longer exists`, fix: REINSTALL };
      }
      if (!existsSync(host)) {
        return { name, status: "fail", detail: `launcher points at ${host}, which no longer exists`, fix: REINSTALL };
      }
    }
    return { name, status: "ok", detail: file };
  });
}

/** The host listens only while the extension holds its native port, so a reachable socket means a connected extension. */
export async function checkConnection(opts: DoctorOptions): Promise<Check[]> {
  const notRunning: Check[] = [
    {
      name: "socket",
      status: "fail",
      detail: `nothing listening on ${opts.socketPath}`,
      fix:
        "open Chrome and check chrome://extensions: Hermes Chrome Control must be loaded and enabled " +
        `(ID ${EXTENSION_ID}); its service worker console names the native host error`,
    },
    { name: "extension", status: "fail", detail: "not connected (the native host is not running)" },
  ];
  const bridge = new SocketBridge({ socketPath: opts.socketPath, connect: opts.connect });
  try {
    const result = await bridge.request<{ version?: string }>("ping", undefined, { timeoutMs: opts.pingTimeoutMs ?? 5_000 });
    return [
      { name: "socket", status: "ok", detail: opts.socketPath },
      { name: "extension", status: "ok", detail: `connected, version ${result?.version ?? "unknown"}` },
    ];
  } catch (err) {
    const code = err instanceof BridgeError ? err.code : "";
    if (code === "extension_disconnected") return notRunning;
    if (code === "busy") {
      return [
        { name: "socket", status: "ok", detail: opts.socketPath },
        {
          name: "extension",
          status: "ok",
          detail: "connected; another client (a Hermes session) is using it right now",
        },
      ];
    }
    return [
      { name: "socket", status: "ok", detail: opts.socketPath },
      {
        name: "extension",
        status: "fail",
        detail: `did not answer ping: ${(err as Error).message}`,
        fix: "reload the extension at chrome://extensions, or restart Chrome",
      },
    ];
  } finally {
    bridge.close();
  }
}

/** Looks for the `chrome-control` entry under mcp_servers in Hermes's config.yaml. */
export function checkHermes(opts: DoctorOptions): Check {
  const hermesHome = opts.env.HERMES_HOME || join(opts.home, ".hermes");
  const configPath = join(hermesHome, "config.yaml");
  const fix =
    `hermes mcp add ${HERMES_SERVER_NAME} --command ${JSON.stringify(opts.nodePath)} ` +
    `--args ${JSON.stringify(opts.mcpEntry)}`;
  if (!existsSync(configPath)) {
    return { name: "hermes mcp", status: "fail", detail: `no ${configPath}`, fix };
  }
  const lines = readFileSync(configPath, "utf8").split("\n");
  const start = lines.findIndex((l) => new RegExp(`^\\s+${HERMES_SERVER_NAME}:\\s*$`).test(l));
  if (start === -1) {
    return { name: "hermes mcp", status: "fail", detail: `no '${HERMES_SERVER_NAME}' entry in ${configPath}`, fix };
  }
  // The entry's block: the following lines indented deeper than its key.
  const indent = /^\s*/.exec(lines[start]!)![0].length;
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && /^\s*/.exec(line)![0].length <= indent) break;
    block.push(line);
  }
  const text = block.join("\n");
  if (/^\s*enabled:\s*false\s*$/m.test(text)) {
    return { name: "hermes mcp", status: "warn", detail: `'${HERMES_SERVER_NAME}' is disabled in ${configPath}`, fix };
  }
  // Absolute paths the entry starts: the node binary and the server script.
  const missing = [...text.matchAll(/["']?(\/[^"'\s,\]]+)/g)]
    .map((m) => m[1]!)
    .filter((p) => (p.endsWith(".js") || /\/node$/.test(p)) && !existsSync(p));
  if (missing.length > 0) {
    return { name: "hermes mcp", status: "fail", detail: `'${HERMES_SERVER_NAME}' points at missing ${missing.join(", ")}`, fix };
  }
  return { name: "hermes mcp", status: "ok", detail: `'${HERMES_SERVER_NAME}' in ${configPath}` };
}

export async function runDoctor(opts: DoctorOptions): Promise<Check[]> {
  const checks: Check[] = [checkNode(opts)];
  if (opts.platform !== "linux" && opts.platform !== "darwin") {
    checks.push({ name: "platform", status: "fail", detail: `${opts.platform} is not supported yet (Linux and macOS only)` });
    return checks;
  }
  checks.push(...checkHostManifests(opts));
  checks.push(...(await checkConnection(opts)));
  checks.push(checkHermes(opts));
  return checks;
}

const MARK: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗" };

export function formatReport(checks: Check[]): string {
  const out = checks.map((c) => {
    const line = `${MARK[c.status]} ${c.name}: ${c.detail}`;
    return c.fix ? `${line}\n    fix: ${c.fix}` : line;
  });
  const failed = checks.filter((c) => c.status === "fail").length;
  out.push("", failed === 0 ? "All checks passed." : `${failed} check(s) failed.`);
  return out.join("\n");
}
