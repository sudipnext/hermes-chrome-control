#!/usr/bin/env node
// Native messaging host. Chrome starts it when the extension calls
// chrome.runtime.connectNative(); it lives as long as that port.
//
// stdout carries native messaging frames only. Everything else goes to the log
// file (HERMES_CHROME_CONTROL_LOG, default ~/.local/state/hermes-chrome-control/native-host.log).
import { hostSockets } from "@hermes-chrome-control/shared/socket-path";
import { browserFromLaunch } from "./browser.js";
import { TrustedInput } from "./bidi.js";
import { startHost } from "./host.js";
import { defaultLogPath, fileLogger } from "./log.js";
import { HostAlreadyRunningError } from "./socket.js";

const log = fileLogger(defaultLogPath());

// A stray console.log would corrupt the protocol stream.
console.log = console.info = console.debug = console.warn = console.error = (...args: unknown[]) =>
  log("console:", ...args);

process.on("uncaughtException", (err) => {
  log("uncaught exception:", err);
  process.exit(1);
});
process.on("unhandledRejection", (err) => log("unhandled rejection:", err));

async function main(): Promise<void> {
  // Chrome passes the caller's origin, e.g. chrome-extension://<id>/; Firefox
  // the host manifest path and the add-on ID.
  const args = process.argv.slice(2);
  const browser = browserFromLaunch(args);
  log("starting; args:", args, "browser:", browser);
  const { path: socketPath, aliases } = hostSockets(browser);
  // Firefox: trusted input over WebDriver BiDi, when Firefox exposes it.
  const trusted = browser === "firefox" ? new TrustedInput({ log }) : undefined;
  let host;
  try {
    host = await startHost({
      socketPath,
      aliasPaths: aliases,
      input: process.stdin,
      output: process.stdout,
      log,
      ...(trusted ? { onExtensionRequest: (method: string, params: unknown) => trusted.handle(method, params) } : {}),
    });
  } catch (err) {
    log(err instanceof HostAlreadyRunningError ? err.message : err);
    process.exit(1);
  }
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(signal, () => void host.close(signal));
  }
  await host.closed;
  await trusted?.close("host exiting");
  log("exiting");
  process.exit(0);
}

void main();
