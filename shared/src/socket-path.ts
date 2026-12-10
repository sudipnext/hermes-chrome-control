// Node-only: where the native host listens and the MCP server connects.
// Kept out of the main entry so the extension bundle never pulls in node:*.
//
// Both sides must land on the same path without talking to each other. The
// native host is started by Chrome and always has XDG_RUNTIME_DIR; the MCP
// server may not (MCP clients often start servers with a filtered
// environment: HOME, PATH, SHELL, TERM, USER, LOGNAME). So without
// XDG_RUNTIME_DIR, look for the directory it would have named,
// /run/user/<uid>, before falling back to a private directory in /tmp.
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSERS, SOCKET_FILE_NAME, socketFileName, type BrowserName } from "./protocol.js";

/** What resolving the socket path needs from the system; replaced in tests. */
export interface SocketPathSystem {
  /** The current user id; undefined where there is none (Windows). */
  uid(): number | undefined;
  /** lstat-like: undefined when the path doesn't exist. */
  stat(path: string): { isDirectory(): boolean; uid: number; mode: number } | undefined;
  tmpdir(): string;
  /** Create a private directory (0700) and its parents. */
  mkdirPrivate(path: string): void;
}

export const nodeSocketPathSystem: SocketPathSystem = {
  uid: () => process.getuid?.(),
  stat: (path) => {
    try {
      return lstatSync(path);
    } catch {
      return undefined;
    }
  },
  tmpdir,
  mkdirPrivate: (path) => void mkdirSync(path, { recursive: true, mode: 0o700 }),
};

/**
 * Where /run/user/<uid> lives; HERMES_CHROME_CONTROL_RUN_USER_BASE moves it
 * (for tests, so they never touch the real one).
 */
function runUserBase(env: NodeJS.ProcessEnv): string {
  return env.HERMES_CHROME_CONTROL_RUN_USER_BASE || "/run/user";
}

/**
 * The per-user runtime directory: $XDG_RUNTIME_DIR, else /run/user/<uid> when
 * it is a real directory owned by this user that nobody else can write to;
 * undefined when there is neither.
 */
export function runtimeDir(env: NodeJS.ProcessEnv = process.env, sys: SocketPathSystem = nodeSocketPathSystem): string | undefined {
  if (env.XDG_RUNTIME_DIR) return env.XDG_RUNTIME_DIR;
  const uid = sys.uid();
  if (uid === undefined) return undefined;
  const dir = join(runUserBase(env), String(uid));
  const st = sys.stat(dir);
  if (!st || !st.isDirectory() || st.uid !== uid || (st.mode & 0o022) !== 0) return undefined;
  return dir;
}

/**
 * $HERMES_CHROME_CONTROL_SOCKET, else hermes-chrome-control.sock in the
 * runtime directory (see runtimeDir), else in a private directory in /tmp.
 * The socket name of 0.1.3 and older; the Chrome host keeps it as an alias.
 */
export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env, sys: SocketPathSystem = nodeSocketPathSystem): string {
  if (env.HERMES_CHROME_CONTROL_SOCKET) return env.HERMES_CHROME_CONTROL_SOCKET;
  return join(socketDir(env, sys), SOCKET_FILE_NAME);
}

/** The runtime directory (see runtimeDir), else a private directory in /tmp. */
export function socketDir(env: NodeJS.ProcessEnv = process.env, sys: SocketPathSystem = nodeSocketPathSystem): string {
  const runtime = runtimeDir(env, sys);
  if (runtime) return runtime;
  // No runtime dir (unusual on a desktop session): use a private dir in /tmp.
  const dir = join(sys.tmpdir(), `hermes-chrome-control-${sys.uid() ?? "user"}`);
  sys.mkdirPrivate(dir);
  return dir;
}

/** The environment variable that pins one browser's socket, e.g. HERMES_CHROME_CONTROL_SOCKET_FIREFOX. */
export function socketEnvName(browser: BrowserName): string {
  return `HERMES_CHROME_CONTROL_SOCKET_${browser.toUpperCase()}`;
}

/** Explicit socket paths from the environment, if any are set. */
function explicitSockets(env: NodeJS.ProcessEnv): Partial<Record<BrowserName, string>> | undefined {
  const out: Partial<Record<BrowserName, string>> = {};
  for (const browser of BROWSERS) {
    const path = env[socketEnvName(browser)];
    if (path) out[browser] = path;
  }
  // The pre-0.1.4 variable names the Chrome socket.
  if (!out.chrome && env.HERMES_CHROME_CONTROL_SOCKET) out.chrome = env.HERMES_CHROME_CONTROL_SOCKET;
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface BrowserSockets {
  /** Where the native host for this browser listens. */
  path: string;
  /** Extra paths the host also answers on (the pre-0.1.4 Chrome socket). */
  aliases: string[];
}

/**
 * Where the native host started by `browser` listens:
 * $HERMES_CHROME_CONTROL_SOCKET_<BROWSER> (for Chrome also the older
 * $HERMES_CHROME_CONTROL_SOCKET), else hermes-chrome-control-<browser>.sock
 * in socketDir(). The Chrome host also answers on the 0.1.3 path, so an MCP
 * server from before per-browser sockets still finds it.
 */
export function hostSockets(
  browser: BrowserName,
  env: NodeJS.ProcessEnv = process.env,
  sys: SocketPathSystem = nodeSocketPathSystem,
): BrowserSockets {
  const explicit = explicitSockets(env);
  if (explicit) {
    const path = explicit[browser];
    if (path) return { path, aliases: [] };
  }
  const dir = socketDir(env, sys);
  return { path: join(dir, socketFileName(browser)), aliases: browser === "chrome" && !explicit ? [join(dir, SOCKET_FILE_NAME)] : [] };
}

export interface ClientSocket {
  browser: BrowserName;
  path: string;
  /** Tried when nothing answers on `path` (an older Chrome host). */
  fallback?: string;
}

/**
 * The sockets the MCP server and doctor try, one per browser. When any
 * HERMES_CHROME_CONTROL_SOCKET* variable is set, only those.
 */
export function clientSockets(env: NodeJS.ProcessEnv = process.env, sys: SocketPathSystem = nodeSocketPathSystem): ClientSocket[] {
  const explicit = explicitSockets(env);
  if (explicit) return BROWSERS.filter((b) => explicit[b]).map((browser) => ({ browser, path: explicit[browser]! }));
  const dir = socketDir(env, sys);
  return BROWSERS.map((browser) => ({
    browser,
    path: join(dir, socketFileName(browser)),
    ...(browser === "chrome" ? { fallback: join(dir, SOCKET_FILE_NAME) } : {}),
  }));
}
