// install.sh / uninstall.sh against a release built by `npm run release`, in
// a throwaway HOME (so the real ~/.config browsers and ~/.hermes are never
// touched) with a fake `hermes` on PATH that records its arguments.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXTENSION_ID, NATIVE_HOST_NAME } from "@hermes-chrome-control/shared";
import { TestBrowser, chromeAvailable, repoRoot } from "./harness.js";

const version: string = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;
const tarballName = `hermes-chrome-control-${version}.tar.gz`;
const nodeDir = dirname(process.execPath);

// What the installers run. The sandbox PATH holds only these (plus node and
// the fake hermes), so browsers or a node installed on this machine don't leak in.
const TOOLS = [
  "bash", "sh", "cat", "cp", "mv", "rm", "ln", "mkdir", "rmdir", "chmod", "mktemp", "readlink", "dirname",
  "basename", "uname", "sed", "awk", "grep", "sort", "head", "tail", "cut", "tr", "paste", "find", "tar",
  "gzip", "curl", "sha256sum", "yes", "env", "nohup",
];

let work: string;
let releaseDir: string;
let toolbox: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "hcc-installer-"));
  releaseDir = join(work, "release");
  toolbox = join(work, "toolbox");
  mkdirSync(toolbox);
  for (const tool of TOOLS) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found.startsWith("/")) symlinkSync(found, join(toolbox, tool));
  }
  const built = spawnSync(process.execPath, [join(repoRoot, "scripts/release.mjs"), "--no-build", "--out", releaseDir], {
    encoding: "utf8",
  });
  expect(built.status, built.stderr).toBe(0);
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

interface Sandbox {
  home: string;
  bin: string;
  root: string;
  hermesLog: string;
  run(script: string, args: string[], opts?: { env?: Record<string, string>; withNode?: boolean; input?: string }): SpawnSyncReturns<string>;
  hermesCalls(): string[];
}

let sandboxes = 0;

/** A fresh HOME with Google Chrome and Brave "installed" (their config dirs exist). */
function sandbox(opts: { browsers?: string[]; hermes?: boolean } = {}): Sandbox {
  const base = join(work, `sandbox-${++sandboxes}`);
  const home = join(base, "home");
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  for (const dir of opts.browsers ?? [".config/google-chrome", ".config/BraveSoftware/Brave-Browser"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  const hermesLog = join(home, "hermes-calls.log");
  if (opts.hermes ?? true) {
    writeFileSync(join(bin, "hermes"), `#!/bin/sh\necho "$*" >> "$HOME/hermes-calls.log"\n`, { mode: 0o755 });
  }
  return {
    home,
    bin,
    root: join(home, ".local/share/hermes-chrome-control"),
    hermesLog,
    run(script, args, runOpts = {}) {
      const path = [bin, ...(runOpts.withNode === false ? [] : [nodeDir]), toolbox].join(":");
      return spawnSync(join(toolbox, "bash"), runOpts.input === undefined ? [script, ...args] : ["-s", "--", ...args], {
        encoding: "utf8",
        input: runOpts.input,
        timeout: 60_000,
        // A clean environment: no XDG_* or HERMES_HOME from the real session.
        env: { HOME: home, PATH: path, LANG: "C.UTF-8", ...runOpts.env },
      });
    },
    hermesCalls() {
      return existsSync(hermesLog) ? readFileSync(hermesLog, "utf8").trim().split("\n") : [];
    },
  };
}

const installSh = () => join(repoRoot, "install.sh");
const uninstallSh = () => join(repoRoot, "uninstall.sh");
const tarball = () => join(releaseDir, tarballName);
const manifestPath = (home: string, browserDir: string) =>
  join(home, browserDir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`);

/** Every path under dir with its type, for comparing installs. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      out.push(`${relative(dir, p)}${st.isSymbolicLink() ? ` -> ${readlinkSync(p)}` : st.isDirectory() ? "/" : ""}`);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(p);
    }
  };
  walk(dir);
  return out;
}

function expectInstalled(box: Sandbox, browserDirs: string[]): void {
  const { root, home } = box;
  expect(readlinkSync(join(root, "current"))).toBe(version);
  for (const f of ["native-host.js", "mcp-server.js", "VERSION", "LICENSE", "install.sh", "uninstall.sh"]) {
    expect(existsSync(join(root, version, f)), f).toBe(true);
  }
  const extManifest = JSON.parse(readFileSync(join(root, "extension/manifest.json"), "utf8"));
  expect(extManifest.version).toBe(version);
  expect(extManifest.key).toBeTruthy();

  const launcher = join(root, "bin/hermes-chrome-control-host");
  expect(statSync(launcher).mode & 0o111).not.toBe(0);
  expect(readFileSync(launcher, "utf8")).toContain(`"${join(root, "current/native-host.js")}"`);
  for (const dir of browserDirs) {
    const manifest = JSON.parse(readFileSync(manifestPath(home, dir), "utf8"));
    expect(manifest).toEqual({
      name: NATIVE_HOST_NAME,
      description: "Hermes Chrome Control native messaging host",
      path: launcher,
      type: "stdio",
      allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
    });
  }
  expect(readlinkSync(join(home, ".local/bin/hermes-chrome-control"))).toBe(join(root, "bin/hermes-chrome-control"));
}

describe("install.sh source", () => {
  // Under set -o pipefail, `producer | head -n 1` fails with 141 whenever head
  // exits before the producer's last write(2): a race that broke the v0.1.2
  // release run. sed -n 1p reads to EOF instead.
  it.each(["install.sh", "uninstall.sh"])("%s pipes nothing into head -n", (file) => {
    const lines = readFileSync(join(repoRoot, file), "utf8").split("\n");
    expect(lines.filter((l) => /\|\s*head\s+-n/.test(l) && !l.trimStart().startsWith("#"))).toEqual([]);
  });
});

describe("install.sh from a local tarball", () => {
  it("installs, is idempotent, and uninstall.sh removes it", () => {
    const box = sandbox();
    const browsers = [".config/google-chrome", ".config/BraveSoftware/Brave-Browser"];

    const first = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    expectInstalled(box, browsers);
    expect(first.stdout).toContain(join(box.root, "extension"));
    expect(first.stdout).toContain("Load unpacked");
    // Browsers that aren't there get nothing.
    expect(existsSync(join(box.home, ".config/microsoft-edge"))).toBe(false);
    expect(existsSync(join(box.home, ".config/chromium"))).toBe(false);

    const node = readFileSync(join(box.root, "bin/hermes-chrome-control-host"), "utf8").match(/exec "([^"]+)"/)?.[1];
    expect(node).toBe(process.execPath);
    const addCall = `mcp add chrome-control --command ${process.execPath} --args ${join(box.root, "current/mcp-server.js")}`;
    expect(box.hermesCalls()).toEqual([addCall]);

    // The doctor runs from the install and sees both manifests (no Chrome running: socket fails).
    const doctor = spawnSync(join(box.home, ".local/bin/hermes-chrome-control"), ["doctor"], {
      encoding: "utf8",
      env: { HOME: box.home, PATH: "/usr/bin:/bin", HERMES_CHROME_CONTROL_SOCKET: join(work, "none.sock") },
    });
    expect(doctor.stdout).toContain("✓ host manifest (Google Chrome)");
    expect(doctor.stdout).toContain("✓ host manifest (Brave)");
    expect(doctor.stdout).toContain("✗ socket");
    expect(doctor.status).toBe(1);

    const before = tree(box.home).filter((p) => !p.startsWith("hermes-calls.log"));
    const second = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"]);
    expect(second.status, second.stderr).toBe(0);
    expect(tree(box.home).filter((p) => !p.startsWith("hermes-calls.log"))).toEqual(before);
    expect(box.hermesCalls()).toEqual([addCall, addCall]);

    const removed = box.run(uninstallSh(), ["--yes"]);
    expect(removed.status, removed.stderr).toBe(0);
    for (const dir of browsers) expect(existsSync(manifestPath(box.home, dir))).toBe(false);
    expect(existsSync(box.root)).toBe(false);
    expect(existsSync(join(box.home, ".local/bin/hermes-chrome-control"))).toBe(false);
    expect(box.hermesCalls().at(-1)).toBe("mcp remove chrome-control");
    // The browsers' own directories stay.
    for (const dir of browsers) expect(existsSync(join(box.home, dir))).toBe(true);
  });

  it("replaces an older version, keeps the extension at the same path, and says to reload", () => {
    const box = sandbox();
    mkdirSync(join(box.root, "0.0.1"), { recursive: true });
    writeFileSync(join(box.root, "0.0.1/VERSION"), "0.0.1\n");
    symlinkSync("0.0.1", join(box.root, "current"));
    const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"]);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(box.root, "0.0.1"))).toBe(false);
    expectInstalled(box, [".config/google-chrome"]);
    expect(r.stdout).toContain(`Updated 0.0.1 -> ${version}.`);
    expect(r.stdout).toContain("Open chrome://extensions and click Reload on the Hermes card (or restart Chrome).");
    // Not the first-install steps.
    expect(r.stdout).not.toContain("Developer mode");
    expect(r.stdout).toContain("hermes-chrome-control doctor");

    const again = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"]);
    expect(again.stdout).toContain(`${version} was already installed`);
    expect(again.stdout).toContain("click Reload");
  });

  it("--no-hermes prints the config instead of calling hermes", () => {
    const box = sandbox();
    const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open", "--no-hermes"]);
    expect(r.status, r.stderr).toBe(0);
    expect(box.hermesCalls()).toEqual([]);
    expect(r.stdout).toContain("mcp_servers:\n  chrome-control:");
    expect(r.stdout).toContain(`args: ["${join(box.root, "current/mcp-server.js")}"]`);
  });

  it("prints the config when hermes is not on PATH", () => {
    const box = sandbox({ hermes: false });
    const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("not on PATH");
    expect(r.stdout).toContain("mcp_servers:");
  });

  it("registers for Google Chrome when no browser is found", () => {
    const box = sandbox({ browsers: [] });
    const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("found no Chrome");
    expect(existsSync(manifestPath(box.home, ".config/google-chrome"))).toBe(true);
  });

  it("uses the macOS browser directories on Darwin", () => {
    const chrome = "Library/Application Support/Google/Chrome";
    const edge = "Library/Application Support/Microsoft Edge";
    const box = sandbox({ browsers: [chrome, edge] });
    const env = { HCC_TEST_OS: "Darwin" };
    const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"], { env });
    expect(r.status, r.stderr).toBe(0);
    expectInstalled(box, [chrome, edge]);
    expect(existsSync(join(box.home, ".config"))).toBe(false);
    const u = box.run(uninstallSh(), ["--yes"], { env });
    expect(u.status, u.stderr).toBe(0);
    expect(existsSync(manifestPath(box.home, chrome))).toBe(false);
    expect(existsSync(manifestPath(box.home, edge))).toBe(false);
  });

  it("installs the files next to it when run from an unpacked tarball", () => {
    const box = sandbox();
    const unpacked = join(work, `unpacked-${sandboxes}`);
    mkdirSync(unpacked);
    expect(spawnSync("tar", ["-xzf", tarball(), "-C", unpacked]).status).toBe(0);
    const r = box.run(join(unpacked, `hermes-chrome-control-${version}`, "install.sh"), ["--yes", "--no-open"]);
    expect(r.status, r.stderr).toBe(0);
    expectInstalled(box, [".config/google-chrome"]);
  });
});

describe("install.sh downloading a release", () => {
  /** Lays out a fake releases site: <base>/latest/download/* and <base>/download/v<version>/*. */
  function releaseSite(corrupt = false, opts: { xpi?: boolean } = {}): string {
    const base = join(work, `site-${++sandboxes}`);
    const xpiName = `hermes-chrome-control-firefox-${version}.xpi`;
    for (const dir of [join(base, "latest/download"), join(base, "download", `v${version}`)]) {
      mkdirSync(dir, { recursive: true });
      copyFileSync(join(releaseDir, "SHA256SUMS"), join(dir, "SHA256SUMS"));
      copyFileSync(tarball(), join(dir, tarballName));
      if (corrupt) writeFileSync(join(dir, tarballName), "not the release");
      if (opts.xpi) {
        writeFileSync(join(dir, xpiName), "signed add-on");
        writeFileSync(join(dir, "SHA256SUMS"), `${readFileSync(join(dir, "SHA256SUMS"), "utf8")}${"0".repeat(64)}  ${xpiName}\n`);
      }
    }
    return `file://${base}`;
  }

  it("with Firefox, registers its host and offers the signed add-on from the release", () => {
    const box = sandbox({ browsers: [".config/google-chrome", ".mozilla/firefox"] });
    const site = releaseSite(false, { xpi: true });
    const env = { HERMES_CHROME_CONTROL_RELEASE_URL: site };
    const r = box.run(installSh(), ["--yes", "--no-open"], { env });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const ffManifest = JSON.parse(readFileSync(join(box.home, ".mozilla/native-messaging-hosts", `${NATIVE_HOST_NAME}.json`), "utf8"));
    expect(ffManifest.allowed_extensions).toEqual(["hermes-chrome-control@sudipnext.github.io"]);
    const xpiUrl = `${site}/download/v${version}/hermes-chrome-control-firefox-${version}.xpi`;
    expect(r.stdout).toContain('click "Add" when Firefox asks');
    expect(r.stdout).toContain(xpiUrl);
    expect(r.stdout).not.toContain("Load Temporary Add-on");

    // An update from a release that had the signed add-on: Firefox updates it itself.
    writeFileSync(join(box.root, "current/VERSION"), "0.2.0-old\n");
    const update = box.run(installSh(), ["--yes", "--no-open"], { env });
    expect(update.status, update.stderr).toBe(0);
    expect(update.stdout).toContain(`Updated 0.2.0-old -> ${version}.`);
    expect(update.stdout).toContain("Firefox updates the add-on by itself");
    expect(update.stdout).toContain(xpiUrl);
  });

  it("with Firefox and no signed add-on in the release, explains the temporary add-on", () => {
    const box = sandbox({ browsers: [".config/google-chrome", ".mozilla/firefox"] });
    const r = box.run(installSh(), ["--yes", "--no-open"], { env: { HERMES_CHROME_CONTROL_RELEASE_URL: releaseSite() } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("this release has no signed add-on");
    expect(r.stdout).toContain(join(box.root, "extension-firefox/manifest.json"));
  });

  it("downloads the latest release, checks it, and installs it (curl | bash)", () => {
    const box = sandbox();
    const env = { HERMES_CHROME_CONTROL_RELEASE_URL: releaseSite() };
    // Piped like `curl ... | bash -s -- --yes`: the script arrives on stdin.
    const r = box.run(installSh(), ["--yes", "--no-open"], { env, input: readFileSync(installSh(), "utf8") });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stderr).toContain("Checksum OK");
    expectInstalled(box, [".config/google-chrome"]);
  });

  it("downloads a pinned --version", () => {
    const box = sandbox();
    const env = { HERMES_CHROME_CONTROL_RELEASE_URL: releaseSite() };
    const r = box.run(installSh(), ["--version", version, "--yes", "--no-open"], { env });
    expect(r.status, r.stderr).toBe(0);
    expectInstalled(box, [".config/google-chrome"]);
  });

  it("refuses a tarball whose checksum doesn't match", () => {
    const box = sandbox();
    const env = { HERMES_CHROME_CONTROL_RELEASE_URL: releaseSite(true) };
    const r = box.run(installSh(), ["--yes", "--no-open"], { env });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("checksum mismatch");
    expect(existsSync(join(box.root, "current"))).toBe(false);
    expect(existsSync(manifestPath(box.home, ".config/google-chrome"))).toBe(false);
  });
});

describe("install.sh finding node", () => {
  it("falls back to the newest Hermes-bundled node", () => {
    const box = sandbox();
    for (const v of ["v9.1.0", "v18.2.0", "v22.3.0"]) {
      const dir = join(box.home, `.hermes/tools/node-${v}-linux-x64/bin`);
      mkdirSync(dir, { recursive: true });
      symlinkSync(process.execPath, join(dir, "node"));
    }
    const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"], { withNode: false });
    expect(r.status, r.stderr).toBe(0);
    const pinned = join(box.home, ".hermes/tools/node-v22.3.0-linux-x64/bin/node");
    expect(readFileSync(join(box.root, "bin/hermes-chrome-control-host"), "utf8")).toContain(`exec "${pinned}"`);
    expect(box.hermesCalls()[0]).toContain(`--command ${pinned} `);
  });

  it("exits with a clear message when there is no node", () => {
    const box = sandbox();
    const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"], { withNode: false });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Node.js 20 or newer is required");
    expect(existsSync(box.root)).toBe(false);
  });
});

describe.skipIf(!chromeAvailable)("installed release in Chrome for Testing", () => {
  it("the host from the install connects the installed extension; doctor passes", async () => {
    const browser = new TestBrowser("installed");
    try {
      const box = sandbox({ browsers: [".config"] });
      // Chrome looks for host manifests in its user data dir: make that the sandbox's "Google Chrome".
      symlinkSync(browser.profileDir, join(box.home, ".config/google-chrome"));
      const r = box.run(installSh(), ["--tarball", tarball(), "--yes", "--no-open"]);
      expect(r.status, r.stderr).toBe(0);

      browser.launch([], { extensionDir: join(box.root, "extension") });
      await browser.waitForReady();

      const hermesHome = join(box.home, ".hermes");
      mkdirSync(hermesHome, { recursive: true });
      writeFileSync(
        join(hermesHome, "config.yaml"),
        `mcp_servers:\n  chrome-control:\n    command: ${process.execPath}\n    args:\n      - ${join(box.root, "current/mcp-server.js")}\n    enabled: true\n`,
      );
      const doctor = spawnSync(join(box.home, ".local/bin/hermes-chrome-control"), ["doctor"], {
        encoding: "utf8",
        env: { HOME: box.home, PATH: "/usr/bin:/bin", HERMES_CHROME_CONTROL_SOCKET: browser.socketPath },
      });
      expect(doctor.stdout).toContain(`✓ extension: connected, version ${version}`);
      expect(doctor.stdout).toContain("✓ hermes mcp");
      expect(doctor.stdout).toContain("All checks passed.");
      expect(doctor.status, doctor.stdout).toBe(0);
    } finally {
      await browser.dispose();
    }
  });
});
