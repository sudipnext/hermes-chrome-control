// Node-only: where the native host listens and the MCP server connects.
// Kept out of the main entry so the extension bundle never pulls in node:*.
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOCKET_FILE_NAME } from "./protocol.js";

/** $HERMES_CHROME_CONTROL_SOCKET, else $XDG_RUNTIME_DIR/hermes-chrome-control.sock. */
export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HERMES_CHROME_CONTROL_SOCKET) return env.HERMES_CHROME_CONTROL_SOCKET;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, SOCKET_FILE_NAME);
  // No runtime dir (unusual on a desktop session): use a private dir in /tmp.
  const dir = join(tmpdir(), `hermes-chrome-control-${process.getuid?.() ?? "user"}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, SOCKET_FILE_NAME);
}
