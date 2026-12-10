import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXTENSION_ID, ErrorCodes, LineDecoder, NATIVE_HOST_NAME, encodeLine } from "@hermes-chrome-control/shared";
import { BridgeError, NOT_CONNECTED_MESSAGE } from "../src/bridge.js";
import {
  browserDirs,
  checkConnection,
  checkConnections,
  checkHermes,
  checkHostManifests,
  formatReport,
  runDoctor,
  sameRelease,
  type DoctorOptions,
} from "../src/doctor.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hcc-doctor-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function options(overrides: Partial<DoctorOptions> = {}): DoctorOptions {
  return {
    platform: "linux",
    home,
    env: {},
    nodeVersion: "v22.1.0",
    nodePath: process.execPath,
    mcpEntry: "/opt/hcc/current/mcp-server.js",
    socketPath: "/fake.sock",
    connect: async () => {
      throw new BridgeError(ErrorCodes.ExtensionDisconnected, NOT_CONNECTED_MESSAGE);
    },
    ...overrides,
  };
}

/** A host manifest plus a launcher pinning node and a host script, like install.sh writes. */
function writeManifest(browserDir: string, opts: { origin?: string; node?: string; hostScript?: boolean } = {}): void {
  const dir = join(home, browserDir, "NativeMessagingHosts");
  mkdirSync(dir, { recursive: true });
  const host = join(home, "native-host.js");
  if (opts.hostScript ?? true) writeFileSync(host, "");
  const launcher = join(home, "launcher");
  writeFileSync(launcher, `#!/bin/sh\nexec "${opts.node ?? process.execPath}" "${host}" "$@"\n`);
  chmodSync(launcher, 0o755);
  writeFileSync(
    join(dir, `${NATIVE_HOST_NAME}.json`),
    JSON.stringify({ name: NATIVE_HOST_NAME, path: launcher, type: "stdio", allowed_origins: [opts.origin ?? `chrome-extension://${EXTENSION_ID}/`] }),
  );
}

/** A connector to a fake native host that answers each request with `reply(request)`. */
function fakeHost(reply: (request: { id: number; method: string }) => unknown) {
  return async (): Promise<Duplex> => {
    const [client, server] = duplexPair();
    const decoder = new LineDecoder();
    server.on("data", (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) server.write(encodeLine(reply(message as { id: number; method: string })));
    });
    return client;
  };
}

describe("EXTENSION_ID", () => {
  it("is the ID Chrome derives from the manifest key", () => {
    const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../extension/manifest.json"), "utf8"));
    const hash = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
    const id = [...hash].map((c) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16))).join("");
    expect(id).toBe(EXTENSION_ID);
  });

  it("matches install.sh", () => {
    const install = readFileSync(resolve(import.meta.dirname, "../../install.sh"), "utf8");
    expect(install).toContain(`EXTENSION_ID="${EXTENSION_ID}"`);
  });
});

describe("browserDirs", () => {
  it("uses ~/.config (or XDG_CONFIG_HOME) on Linux", () => {
    expect(browserDirs("linux", "/h", {}).map((b) => b.dir)).toEqual([
      "/h/.config/google-chrome",
      "/h/.config/chromium",
      "/h/.config/BraveSoftware/Brave-Browser",
      "/h/.config/microsoft-edge",
    ]);
    expect(browserDirs("linux", "/h", { XDG_CONFIG_HOME: "/x" })[0]!.dir).toBe("/x/google-chrome");
  });

  it("uses ~/Library/Application Support on macOS", () => {
    expect(browserDirs("darwin", "/h", {}).map((b) => b.dir)).toEqual([
      "/h/Library/Application Support/Google/Chrome",
      "/h/Library/Application Support/Chromium",
      "/h/Library/Application Support/BraveSoftware/Brave-Browser",
      "/h/Library/Application Support/Microsoft Edge",
    ]);
  });
});

describe("checkHostManifests", () => {
  it("fails when no browser profile exists", () => {
    expect(checkHostManifests(options())).toMatchObject([{ name: "browsers", status: "fail" }]);
  });

  it("checks each browser that has a profile", () => {
    writeManifest(".config/google-chrome");
    mkdirSync(join(home, ".config/BraveSoftware/Brave-Browser"), { recursive: true });
    const checks = checkHostManifests(options());
    expect(checks).toMatchObject([
      { name: "host manifest (Google Chrome)", status: "ok" },
      { name: "host manifest (Brave)", status: "fail" },
    ]);
    expect(checks[1]!.detail).toContain("missing");
    expect(checks[1]!.fix).toContain("install.sh");
  });

  it("fails on a manifest for another extension ID", () => {
    writeManifest(".config/google-chrome", { origin: "chrome-extension://abc/" });
    expect(checkHostManifests(options())[0]).toMatchObject({ status: "fail" });
  });

  it("fails when the launcher's node or host script is gone", () => {
    writeManifest(".config/google-chrome", { node: "/nonexistent/node" });
    expect(checkHostManifests(options())[0]!.detail).toContain("/nonexistent/node");
    writeManifest(".config/google-chrome", { hostScript: false });
    rmSync(join(home, "native-host.js"));
    expect(checkHostManifests(options())[0]!.detail).toContain("native-host.js");
  });
});

describe("checkConnection", () => {
  it("reports the host not running", async () => {
    const checks = await checkConnection(options());
    expect(checks).toMatchObject([
      { name: "socket", status: "fail" },
      { name: "extension", status: "fail" },
    ]);
    expect(checks[0]!.fix).toContain("chrome://extensions");
  });

  it("reports a connected extension and its version", async () => {
    const connect = fakeHost((req) => ({ id: req.id, result: { pong: true, version: "9.9.9" } }));
    expect(await checkConnection(options({ connect }))).toMatchObject([
      { name: "socket", status: "ok" },
      { name: "extension", status: "ok", detail: "connected, version 9.9.9" },
    ]);
  });

  it("warns, with the Reload hint, when the connected extension is older than the install", async () => {
    const connect = fakeHost((req) => ({ id: req.id, result: { pong: true, version: "0.1.0" } }));
    const checks = await checkConnection(options({ connect, installedVersion: "0.1.3" }));
    expect(checks[1]).toEqual({
      name: "extension",
      status: "warn",
      detail: "connected, version 0.1.0, but 0.1.3 is installed",
      fix: "open chrome://extensions and click Reload on the Hermes card (or restart Chrome)",
    });
    expect(formatReport(checks)).toContain("⚠ extension: connected, version 0.1.0, but 0.1.3 is installed");
    expect((await checkConnection(options({ connect, installedVersion: "0.1.0" })))[1]).toMatchObject({ status: "ok" });
  });

  it("counts the addons.mozilla.org copy (x.y.z.N) as the installed release x.y.z", async () => {
    expect(sameRelease("0.2.2.1", "0.2.2")).toBe(true);
    expect(sameRelease("0.2.2.3", "0.2.2")).toBe(true);
    expect(sameRelease("0.2.2", "0.2.2")).toBe(true);
    expect(sameRelease("0.2.1.1", "0.2.2")).toBe(false);
    expect(sameRelease("0.2.20", "0.2.2")).toBe(false);
    const listed = fakeHost((req) => ({ id: req.id, result: { pong: true, version: "0.2.2.1" } }));
    expect((await checkConnection(options({ connect: listed, installedVersion: "0.2.2" }), "firefox"))[1]).toEqual({
      name: "extension",
      status: "ok",
      detail: "connected, version 0.2.2.1",
    });
    const older = fakeHost((req) => ({ id: req.id, result: { pong: true, version: "0.2.1.1" } }));
    expect((await checkConnection(options({ connect: older, installedVersion: "0.2.2" }), "firefox"))[1]).toMatchObject({
      status: "warn",
      detail: "connected, version 0.2.1.1, but 0.2.2 is installed",
    });
  });

  it("gives Firefox its own update hint, and still counts a stale extension as connected", async () => {
    const connect = async (path: string) =>
      fakeHost((req) => ({ id: req.id, result: { pong: true, version: path.includes("firefox") ? "0.1.9" : "0.2.0" } }))();
    const checks = await checkConnections(
      options({
        connect,
        installedVersion: "0.2.0",
        sockets: [
          { browser: "chrome", path: "/run/chrome.sock" },
          { browser: "firefox", path: "/run/firefox.sock" },
        ],
      }),
    );
    expect(checks.map((c) => `${c.name}: ${c.status}`)).toEqual([
      "socket: ok",
      "extension: ok",
      "socket (Firefox): ok",
      "extension (Firefox): warn",
    ]);
    expect(checks[3]!.fix).toMatch(/about:addons .*Check for Updates/);
  });

  it("treats busy (a Hermes session holds the socket) as connected", async () => {
    const connect = fakeHost(() => ({ event: "error", data: { code: "busy", message: "busy" } }));
    // The host closes the connection after its busy event.
    const closing = async () => {
      const socket = await connect();
      socket.once("data", () => setImmediate(() => socket.destroy()));
      return socket;
    };
    const checks = await checkConnection(options({ connect: closing, pingTimeoutMs: 2_000 }));
    expect(checks[1]).toMatchObject({ status: "ok" });
    expect(checks[1]!.detail).toContain("another client");
  });

  it("fails when the extension doesn't answer", async () => {
    const connect = async () => duplexPair()[0];
    const checks = await checkConnection(options({ connect, pingTimeoutMs: 50 }));
    expect(checks).toMatchObject([{ status: "ok" }, { name: "extension", status: "fail" }]);
  });
});

describe("checkHermes", () => {
  const writeConfig = (text: string) => {
    mkdirSync(join(home, ".hermes"), { recursive: true });
    writeFileSync(join(home, ".hermes/config.yaml"), text);
  };

  it("fails without a config, with the hermes mcp add command as the fix", () => {
    const check = checkHermes(options());
    expect(check.status).toBe("fail");
    expect(check.fix).toBe(`hermes mcp add chrome-control --command "${process.execPath}" --args "/opt/hcc/current/mcp-server.js"`);
  });

  it("finds the entry, and honours HERMES_HOME", () => {
    writeFileSync(`${home}/x.js`, "");
    writeConfig(`mcp_servers:\n  chrome-control:\n    command: ${process.execPath}\n    args: ["${home}/x.js"]\n    enabled: true\nother: 1\n`);
    expect(checkHermes(options())).toMatchObject({ status: "ok" });
    expect(checkHermes(options({ env: { HERMES_HOME: join(home, "elsewhere") } }))).toMatchObject({ status: "fail" });
  });

  it("flags a disabled entry and one pointing at a missing script", () => {
    writeConfig(`mcp_servers:\n  chrome-control:\n    command: ${process.execPath}\n    args: ["${home}/x.js"]\n    enabled: false\n`);
    writeFileSync(`${home}/x.js`, "");
    expect(checkHermes(options())).toMatchObject({ status: "warn" });
    writeConfig(`mcp_servers:\n  chrome-control:\n    command: ${process.execPath}\n    args:\n      - /gone/mcp-server.js\n`);
    expect(checkHermes(options()).detail).toContain("/gone/mcp-server.js");
  });

  it("fails when only other servers are configured", () => {
    writeConfig(`mcp_servers:\n  chrome:\n    command: node\n`);
    expect(checkHermes(options())).toMatchObject({ status: "fail" });
  });
});

describe("runDoctor", () => {
  it("rejects old node and unsupported platforms", async () => {
    const checks = await runDoctor(options({ platform: "win32", nodeVersion: "v18.0.0" }));
    expect(checks).toMatchObject([
      { name: "node", status: "fail" },
      { name: "platform", status: "fail" },
    ]);
  });

  it("formats a report with fixes and a summary", async () => {
    const report = formatReport(await runDoctor(options()));
    expect(report).toContain("✓ node: v22.1.0");
    expect(report).toContain("✗ socket");
    expect(report).toContain("    fix: ");
    expect(report).toMatch(/\d check\(s\) failed\.$/);
  });
});
