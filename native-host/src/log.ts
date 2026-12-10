import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Logger = (...args: unknown[]) => void;

export function defaultLogPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HERMES_CHROME_CONTROL_LOG) return env.HERMES_CHROME_CONTROL_LOG;
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "hermes-chrome-control", "native-host.log");
}

function format(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return arg.stack ?? arg.message;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

/**
 * Append-only file logger. stdout belongs to the native messaging protocol, so
 * nothing may ever be printed there; logging failures are swallowed.
 */
export function fileLogger(path: string): Logger {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch {
    // Fall through: appendFileSync will fail and be ignored too.
  }
  return (...args) => {
    const line = `${new Date().toISOString()} [${process.pid}] ${args.map(format).join(" ")}\n`;
    try {
      appendFileSync(path, line, { mode: 0o600 });
    } catch {
      // Nowhere left to report it.
    }
  };
}
