// End-to-end: Chrome for Testing loads extension/dist, the extension starts the
// native host through the manifest install.sh wrote into a throwaway profile,
// and a socket client gets `pong` back. Requires `npm run build` first (`npm
// test` does that). Set CHROME_PATH to use a different Chrome for Testing build.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LineDecoder, NATIVE_HOST_NAME, encodeLine } from "@hermes-chrome-control/shared";

const repoRoot = resolve(import.meta.dirname, "../..");
const chromePath =
  process.env.CHROME_PATH ?? "/home/sudipnext/.hermes/tools/chromium-1254/chrome-linux64/chrome";
const extensionDir = join(repoRoot, "extension/dist");
const manifest = JSON.parse(readFileSync(join(repoRoot, "extension/manifest.json"), "utf8"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

function request(socketPath: string, message: unknown): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(socketPath, () => socket.write(encodeLine(message)));
    const decoder = new LineDecoder();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("no response within 10s"));
    }, 10_000);
    socket.on("data", (chunk: Buffer) => {
      const [first] = decoder.push(chunk);
      if (first === undefined) return;
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(first);
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe.skipIf(!existsSync(chromePath))("extension ⇄ native host round trip", () => {
  let profileDir: string;
  let socketPath: string;
  let logPath: string;
  let chrome: ChildProcess | undefined;
  let chromeOutput = "";

  beforeAll(() => {
    const profilesRoot = join(repoRoot, ".test-profiles");
    mkdirSync(profilesRoot, { recursive: true });
    profileDir = mkdtempSync(join(profilesRoot, "ping-"));
    // Unix socket paths are capped at 108 bytes; the worktree path is long.
    const runtimeDir = process.env.XDG_RUNTIME_DIR ?? tmpdir();
    socketPath = join(runtimeDir, `hcc-test-${process.pid}.sock`);
    logPath = join(profileDir, "native-host.log");

    // Twice: installing over an existing install must work.
    for (let i = 0; i < 2; i++) {
      const install = spawnSync(
        join(repoRoot, "scripts/install.sh"),
        ["--no-build", "--user-data-dir", profileDir],
        { encoding: "utf8" },
      );
      expect(install.status, install.stderr).toBe(0);
    }
    expect(existsSync(join(profileDir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`))).toBe(true);

    chrome = spawn(
      chromePath,
      [
        "--headless=new",
        // Throwaway test browser; Ubuntu's AppArmor blocks the sandbox for
        // binaries outside /opt and /usr.
        "--no-sandbox",
        `--user-data-dir=${profileDir}`,
        `--load-extension=${extensionDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "about:blank",
      ],
      {
        // The host inherits Chrome's environment.
        env: {
          ...process.env,
          HERMES_CHROME_CONTROL_SOCKET: socketPath,
          HERMES_CHROME_CONTROL_LOG: logPath,
        },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    chrome.stdout?.on("data", (d) => (chromeOutput += d));
    chrome.stderr?.on("data", (d) => (chromeOutput += d));
  });

  afterAll(async () => {
    if (chrome?.pid && chrome.exitCode === null) {
      const exited = new Promise((r) => chrome!.once("exit", r));
      process.kill(-chrome.pid, "SIGTERM");
      await Promise.race([exited, sleep(5000)]);
      try {
        process.kill(-chrome.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    rmSync(profileDir, { recursive: true, force: true });
  });

  it("answers ping through the socket", async () => {
    await waitFor(() => existsSync(socketPath), 20_000, `the native host socket\n${chromeOutput}`).catch(
      (err) => {
        const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "(no host log)";
        throw new Error(`${(err as Error).message}\nhost log:\n${log}`);
      },
    );
    const response = await request(socketPath, { id: "ping-1", method: "ping" });
    expect(response).toEqual({ id: "ping-1", result: { pong: true, version: manifest.version } });
  });

  it("answers unknown methods with method_not_found", async () => {
    const response = await request(socketPath, { id: 2, method: "does.not.exist" });
    expect(response).toMatchObject({ id: 2, error: { code: "method_not_found" } });
  });

  it("removes the host socket when Chrome exits", async () => {
    const exited = new Promise((r) => chrome!.once("exit", r));
    process.kill(-chrome!.pid!, "SIGTERM");
    await exited;
    await waitFor(() => !existsSync(socketPath), 5000, "the socket to be removed");
  });

  it("uninstall removes the host manifest and launcher, and can run twice", () => {
    const hostsDir = join(profileDir, "NativeMessagingHosts");
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(
        join(repoRoot, "scripts/install.sh"),
        ["--uninstall", "--user-data-dir", profileDir],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
    }
    expect(existsSync(join(hostsDir, `${NATIVE_HOST_NAME}.json`))).toBe(false);
    expect(existsSync(join(hostsDir, "hermes-chrome-control-host"))).toBe(false);
  });
});
