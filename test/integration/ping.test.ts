// End-to-end: Chrome for Testing loads extension/dist, the extension starts the
// native host through the manifest install.sh wrote into a throwaway profile,
// and a socket client gets `pong` back.
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LineDecoder, NATIVE_HOST_NAME, encodeLine } from "@hermes-chrome-control/shared";
import { TestBrowser, chromeAvailable, repoRoot, runInstall, waitFor } from "./harness.js";

const manifest = JSON.parse(readFileSync(join(repoRoot, "extension/manifest.json"), "utf8"));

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

describe.skipIf(!chromeAvailable)("extension ⇄ native host round trip", () => {
  const browser = new TestBrowser("ping");

  beforeAll(() => {
    // Twice: installing over an existing install must work.
    for (let i = 0; i < 2; i++) {
      const install = browser.install();
      expect(install.status, install.stderr).toBe(0);
    }
    expect(existsSync(join(browser.profileDir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`))).toBe(true);
    browser.launch();
  });

  afterAll(() => browser.dispose());

  it("answers ping through the socket", async () => {
    await browser.waitForSocket();
    const response = await request(browser.socketPath, { id: "ping-1", method: "ping" });
    expect(response).toEqual({ id: "ping-1", result: { pong: true, version: manifest.version } });
  });

  it("answers unknown methods with method_not_found", async () => {
    const response = await request(browser.socketPath, { id: 2, method: "does.not.exist" });
    expect(response).toMatchObject({ id: 2, error: { code: "method_not_found" } });
  });

  it("removes the host socket when Chrome exits", async () => {
    await browser.stop();
    await waitFor(() => !existsSync(browser.socketPath), 5000, "the socket to be removed");
  });

  it("uninstall removes the host manifest and launcher, and can run twice", () => {
    const hostsDir = join(browser.profileDir, "NativeMessagingHosts");
    for (let i = 0; i < 2; i++) {
      const result = runInstall(["--uninstall", "--user-data-dir", browser.profileDir]);
      expect(result.status, result.stderr).toBe(0);
    }
    expect(existsSync(join(hostsDir, `${NATIVE_HOST_NAME}.json`))).toBe(false);
    expect(existsSync(join(hostsDir, "hermes-chrome-control-host"))).toBe(false);
  });
});
