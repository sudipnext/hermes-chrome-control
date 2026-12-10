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
import { SOCKET_FILE_NAME } from "./protocol.js";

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
 */
export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env, sys: SocketPathSystem = nodeSocketPathSystem): string {
  if (env.HERMES_CHROME_CONTROL_SOCKET) return env.HERMES_CHROME_CONTROL_SOCKET;
  const runtime = runtimeDir(env, sys);
  if (runtime) return join(runtime, SOCKET_FILE_NAME);
  // No runtime dir (unusual on a desktop session): use a private dir in /tmp.
  const dir = join(sys.tmpdir(), `hermes-chrome-control-${sys.uid() ?? "user"}`);
  sys.mkdirPrivate(dir);
  return join(dir, SOCKET_FILE_NAME);
}
